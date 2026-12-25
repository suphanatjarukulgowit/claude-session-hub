// Every reply on its way to Claude, so that you can write the next one at once. Replies to one
// session go in order. Different sessions do not wait for each other, except that the Claude app
// can be handed only one at a time.
import { randomUUID } from 'node:crypto'
import { SendError } from './send.js'

const LOOK_AGAIN_MS = 300
const ATTEMPTS = 4

// A job is `waiting`, `running`, then `done` or `failed`. `delivered` says whether the reply reached
// the conversation, which a failed run can still have done.
const isOpen = (job) => job.state === 'waiting' || job.state === 'running'
const isLost = (job) => job.state === 'failed' && !job.delivered

// `routeOf` says how a job goes out now: `via` is 'app' or 'resume', and `run` resolves once it is over.
export function createOutbox({ journal, routeOf, isQuiet = async () => true, onChange = () => {} }) {
  let appBusy = false
  let timer = null
  const find = (id) => journal.jobs.find((job) => job.id === id)

  async function pump() {
    clearTimeout(timer)
    const next = new Map()
    for (const job of journal.jobs) if (isOpen(job) && !next.has(job.sessionId)) next.set(job.sessionId, job)
    for (const job of next.values()) {
      if (job.state !== 'waiting') continue
      const route = await routeOf(job).catch((error) => ({ run: async () => { throw error } }))
      // When the app has to come to the front, it would catch what you are typing.
      if (route.via === 'app' && job.needsFront && !(await isQuiet())) continue
      // It may have been taken back or started meanwhile.
      if (find(job.id)?.state !== 'waiting' || (route.via === 'app' && appBusy)) continue
      start(job, route)
    }
    clearTimeout(timer)
    if (journal.jobs.some((job) => job.state === 'waiting')) timer = setTimeout(pump, LOOK_AGAIN_MS).unref()
  }

  async function start(job, { via, run }) {
    if (via === 'app') appBusy = true
    Object.assign(job, { state: 'running', via, attempts: (job.attempts ?? 0) + 1, startedAt: new Date().toISOString() })
    onChange()
    try {
      await journal.saveJobs()
      await settle(job, run)
    } finally {
      if (via === 'app') appBusy = false
      pump()
    }
  }

  async function settle(job, run) {
    let outcome
    try {
      outcome = await run(job)
    } catch (error) {
      const isFirstInFront = error.needsFront && !job.needsFront
      if (isFirstInFront || (error.interrupted && job.attempts < ATTEMPTS)) {
        if (isFirstInFront) job.attempts -= 1
        Object.assign(job, { state: 'waiting', needsFront: true })
        await journal.saveJobs()
        return onChange()
      }
      if (!(error instanceof SendError)) console.error(error)
      outcome = { error: error.message, delivered: false }
    }
    const { error = null, delivered = true } = outcome ?? {}
    Object.assign(job, { state: error ? 'failed' : 'done', error, delivered, endedAt: new Date().toISOString() })
    await journal.saveJobs()
    onChange()
  }

  return {
    ofSession: (sessionId) => journal.jobs.filter((job) => job.sessionId === sessionId),
    async add(reply) {
      // What is over is no longer needed, but a reply that did not arrive is kept until you deal with it.
      await journal.dropJobs((job) => job.sessionId === reply.sessionId && !isOpen(job) && !isLost(job))
      await journal.addJob({ ...reply, id: randomUUID(), state: 'waiting', delivered: false, error: null })
      onChange()
      pump()
    },
    // False once it is on its way.
    async remove(id) {
      const job = find(id)
      if (job?.state !== 'waiting' && !(job && isLost(job))) return false
      await journal.dropJobs((other) => other === job)
      onChange()
      pump()
      return true
    },
    async retry(id) {
      const job = find(id)
      if (!job || !isLost(job)) return false
      await journal.dropJobs((other) => other === job)
      await journal.addJob({ ...job, state: 'waiting', attempts: 0, needsFront: false, error: null })
      onChange()
      pump()
      return true
    },
    // After a restart. A resumed session has gone on without the hub; anything else was cut off, and
    // is not sent now that the conversation may have moved on.
    async recover({ follow, wasDelivered }) {
      for (const job of journal.jobs) {
        job.id ??= job.startedAt
        if (job.state === 'waiting') await settle(job, async () => ({ error: 'The hub was closed before this was sent.', delivered: false }))
        else if (job.state !== 'running') continue
        else if (job.via !== 'app') settle(job, follow).then(pump)
        else await settle(job, async () => ((await wasDelivered(job)) ? {} : { error: 'The hub was closed while it sent this. Check the chat before you send it again.', delivered: false }))
      }
    }
  }
}

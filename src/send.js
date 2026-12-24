// Sends a message by resuming a closed session with the `claude` command.
//
// A session that is open in the desktop app is refused: two processes writing one transcript split
// the conversation, and the app would not show the message.
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const CLAUDE = process.env.CLAUDE_BIN ?? 'claude'
// With no one to answer a permission prompt, anything these modes would ask about is denied.
const PROCESS_POLL_MS = 1000
const PERMISSION_MODES = new Set(['acceptEdits', 'plan', 'auto'])

export class SendError extends Error {}

// A job is `running`, then `done` or `failed`. `delivered` says whether the message reached the
// conversation, which a failed run can still have done.
export function createSender({ claude = CLAUDE, journal, isLive, wasDelivered, onChange = () => {} }) {
  const children = new Map()
  const starting = new Set()
  const jobOf = (sessionId) => journal.jobs.find((job) => job.sessionId === sessionId) ?? null

  async function send({ sessionId, cliSessionId, cwd, permissionMode, composer, draft, text }) {
    if (starting.has(sessionId) || jobOf(sessionId)?.state === 'running') throw new SendError('Claude is still working on your last message here.')
    starting.add(sessionId)
    try {
      if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new SendError(`The session's folder no longer exists: ${cwd}`)
      if (!(await signedIn())) throw new SendError('The claude command is signed out. Run "claude auth login" in a terminal, then send again.')
      if (await isLive(cliSessionId)) throw new SendError('This session is open in the Claude app. Send your reply there.')
      const job = { sessionId, cliSessionId, composer, draft, text, startedAt: new Date().toISOString(), state: 'running', delivered: false, error: null }
      await journal.putJob(job)
      await run(job, { cwd, permissionMode })
    } finally {
      starting.delete(sessionId)
    }
    onChange()
  }

  // What claude prints goes to files, not to the hub, so that it can finish without the hub and the
  // next start can still read how it ended.
  const outputOf = (job) => path.join(journal.folder, `reply-${job.sessionId}.out`)
  const errorsOf = (job) => path.join(journal.folder, `reply-${job.sessionId}.err`)

  async function run(job, { cwd, permissionMode }) {
    const mode = PERMISSION_MODES.has(permissionMode) ? permissionMode : 'manual'
    const args = ['-p', '--resume', job.cliSessionId, '--permission-mode', mode, '--permission-prompts', 'none', '--output-format', 'json']
    // Detached, so that stopping the hub with Ctrl-C does not take the reply down with it.
    const files = [openSync(outputOf(job), 'w', 0o600), openSync(errorsOf(job), 'w', 0o600)]
    const child = spawn(claude, args, { cwd, env: childEnv(), stdio: ['pipe', ...files], detached: true })
    files.forEach(closeSync)
    children.set(job.sessionId, { pid: child.pid, stopped: false })
    child.stdin.on('error', () => {})
    child.stdin.end(job.text)
    child.on('error', (error) => finish(job, error.message))
    child.on('close', () => ended(job))
    job.pid = child.pid
    await journal.saveJobs()
  }

  async function ended(job) {
    if (children.get(job.sessionId)?.stopped) return finish(job, 'You stopped it.')
    const [output, errors] = await Promise.all([outputOf(job), errorsOf(job)].map((file) => readFile(file, 'utf8').catch(() => '')))
    finish(job, failureIn(output, errors))
  }

  // Follows a reply the hub started before it was restarted, until its process is gone.
  function follow(job) {
    children.set(job.sessionId, { pid: job.pid, stopped: false })
    const timer = setInterval(() => {
      if (isRunning(job.pid)) return
      clearInterval(timer)
      ended(job)
    }, PROCESS_POLL_MS)
  }

  async function finish(job, error) {
    if (job.state !== 'running') return
    const delivered = !error || (await wasDelivered(job))
    children.delete(job.sessionId)
    Object.assign(job, { state: error ? 'failed' : 'done', error, delivered, endedAt: new Date().toISOString() })
    await journal.saveJobs()
    onChange()
  }

  function signedIn() {
    return new Promise((resolve) => {
      const child = spawn(claude, ['auth', 'status'], { env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'] })
      let output = ''
      child.stdout.on('data', (data) => (output += data))
      child.on('error', () => resolve(false))
      child.on('close', () => resolve(/"loggedIn":\s*true/.test(output)))
    })
  }

  return {
    send,
    signedIn,
    jobOf,
    // Replies that were running when the hub last stopped have gone on without it.
    async recover() {
      for (const job of journal.jobs.filter((other) => other.state === 'running')) {
        // The session check guards against another program that has since been given the same number.
        if (isRunning(job.pid) && (await isLive(job.cliSessionId))) follow(job)
        else await ended(job)
      }
    },
    // The process keeps the session until it has exited, so the job ends then and not here.
    stop(sessionId) {
      const running = children.get(sessionId)
      if (!running) return false
      running.stopped = true
      return process.kill(running.pid, 'SIGTERM')
    }
  }
}

// Null for a run that ended well, which is one that printed its result.
function failureIn(output, errors) {
  try {
    const result = JSON.parse(output)
    return result.is_error ? result.result || result.subtype || 'Claude reported an error.' : null
  } catch {
    return errors.trim().slice(-2000) || 'Claude ended without saying how it went. Check the chat before you send it again.'
  }
}

function isRunning(pid) {
  try {
    return Boolean(pid) && process.kill(pid, 0)
  } catch {
    return false
  }
}

// Started from inside a Claude session, the hub would hand that session's identity to the new one.
function childEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'CLAUDECODE' && !name.startsWith('CLAUDE_CODE_')))
}

import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { idleMs } from './src/idle.js'
import { createJournal } from './src/journal.js'
import { createOutbox } from './src/outbox.js'
import { answersFit, replyQuote, resolveQuestions, yesOrNo } from './src/questions.js'
import { createSender, SendError } from './src/send.js'
import { createSessionStore, liveProcesses } from './src/sessions.js'
import { createTypist } from './src/typist.js'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT ?? 4123)
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`])
const TOKEN = randomBytes(24).toString('hex')
const POLL_MS = 3000
const SIGN_IN_POLL_MS = 60_000
const MESSAGE_LIMIT = 200
// How long you have to be still before the Claude app may come to the front, when it has to.
const QUIET_MS = 1500
const ASSETS = { '/app.js': 'text/javascript', '/style.css': 'text/css' }

const store = createSessionStore()
const journal = await createJournal(process.env.HUB_DATA ?? path.join(ROOT, 'data'))
const listeners = new Set()
const sender = createSender({ journal, isLive: async (id) => (await liveProcesses()).has(id), wasDelivered })
const typist = createTypist()
const outbox = createOutbox({ journal, routeOf, isQuiet: async () => (await idleMs()) > QUIET_MS, onChange: () => publish() })
let version = ''
let signedIn = false
// Changes with the files of the page, so that a page left open can load itself again.
let pageVersion = ''

async function refresh() {
  pageVersion = (await Promise.all(['index.html', 'app.js', 'style.css'].map(async (file) => (await stat(path.join(ROOT, 'public', file))).mtimeMs))).join('-')
  await store.refresh()
  // The app keeps only its newest note, and the next Auto-fix turn overwrites it.
  for (const { action } of store.all()) if (action) await journal.addAction(action)
}

function questionsOf({ summary: { id }, transcript }) {
  const ours = ({ id: noteId }) => noteId.startsWith(`${id}:`)
  return resolveQuestions(transcript.events, { marks: journal.marks.filter(ours), actions: journal.actions.filter(ours) })
}

async function wasDelivered({ sessionId, text, startedAt }) {
  await store.refresh()
  // The app's message box may turn an empty line into a line break.
  const words = (value) => value.replace(/\s+/g, ' ').trim()
  return Boolean(store.get(sessionId)?.transcript.messages.some((message) => message.role === 'you' && message.at >= startedAt && words(message.text) === words(text ?? '')))
}

function snapshot() {
  const sessions = []
  const questions = []
  for (const session of store.all()) {
    const own = questionsOf(session)
    const { id } = session.summary
    sessions.push({ ...session.summary, pending: own.filter((question) => question.status === 'pending').length, jobs: outbox.ofSession(id).map(shownJob) })
    questions.push(...own.map((question) => ({ ...question, sessionId: id, quote: replyQuote(question.text), options: question.options.length || question.parts.length ? question.options : yesOrNo(question.text) })))
  }
  sessions.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
  questions.sort((a, b) => b.at.localeCompare(a.at))
  return { sessions, questions, signedIn, pageVersion }
}

const shownJob = ({ id, kind, composer, questionId, draft, answers, state, via, attempts, needsFront, error, delivered }) => ({ id, kind, composer, questionId, draft, answers, state, via, attempts, needsFront, error, delivered })

function publish() {
  const next = JSON.stringify(snapshot())
  if (next === version) return
  version = next
  for (const response of listeners) response.write('data: changed\n\n')
}

async function checkSignIn() {
  signedIn = await sender.signedIn()
  publish()
}

checkSignIn()
setInterval(checkSignIn, SIGN_IN_POLL_MS)
setInterval(() => {
  refresh().then(publish).catch((error) => console.error(error))
}, POLL_MS)

async function handle(request, response) {
  // Transcripts hold private work, so a page on another site must not reach them by pointing its
  // own hostname at this machine.
  if (!HOSTS.has(request.headers.host)) return reply(response, 403, { error: 'Open the hub on localhost.' })
  const { pathname } = new URL(request.url, `http://${request.headers.host}`)
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent)

  if (request.method === 'GET') {
    if (pathname === '/') return page(response)
    if (ASSETS[pathname]) return asset(response, pathname)
    if (pathname === '/api/events') return subscribe(request, response)
    if (pathname === '/api/state') {
      await refresh()
      return reply(response, 200, snapshot())
    }
    if (parts[1] === 'sessions' && parts[2]) return showSession(response, parts[2])
  }
  if (request.method === 'POST') {
    if (request.headers['x-hub-token'] !== TOKEN) return reply(response, 403, { error: 'Reload the page and try again.' })
    if (pathname === '/api/questions/status') return markQuestions(response, await body(request))
    if (parts[1] === 'sessions' && parts[3] === 'send') return sendMessage(response, parts[2], await body(request))
    if (parts[1] === 'sessions' && parts[3] === 'answer') return answerPrompt(response, parts[2], await body(request))
    if (parts[1] === 'jobs' && parts[3] === 'remove') return changed(response, await outbox.remove(parts[2]))
    if (parts[1] === 'jobs' && parts[3] === 'retry') return changed(response, await outbox.retry(parts[2]))
    if (parts[1] === 'sessions' && parts[3] === 'stop') return reply(response, 200, { stopped: sender.stop(parts[2]) })
  }
  reply(response, 404, { error: 'Not found' })
}

async function showSession(response, id) {
  await refresh()
  const session = store.get(id)
  if (!session) return reply(response, 404, { error: 'This session is no longer on this computer.' })
  const { messages } = session.transcript
  reply(response, 200, { messages: messages.slice(-MESSAGE_LIMIT), hidden: Math.max(0, messages.length - MESSAGE_LIMIT) })
}

async function markQuestions(response, { ids, status }) {
  if (!['pending', 'solved'].includes(status)) return reply(response, 422, { error: 'Status must be pending or solved.' })
  const known = new Set(store.all().flatMap(questionsOf).map((question) => question.id))
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => known.has(id))) return reply(response, 404, { error: 'This question is gone. Reload the page.' })
  const at = new Date().toISOString()
  await journal.addMarks(...ids.map((id) => ({ id, status, at })))
  publish()
  reply(response, 200, { ok: true })
}

async function sendMessage(response, id, { text, questionId, composer }) {
  await refresh()
  const session = store.get(id)
  if (!session) return reply(response, 404, { error: 'This session is no longer on this computer.' })
  if (typeof text !== 'string' || !text.trim()) return reply(response, 422, { error: 'Write a message first.' })
  const question = questionId && questionsOf(session).find((other) => other.id === questionId)
  if (questionId && !question) return reply(response, 409, { error: 'This question is gone. Reload the page.' })
  if (questionId && isAnswering(id, questionId)) return reply(response, 409, { error: 'Your answer to this question is already on its way.' })
  await outbox.add({ kind: 'message', sessionId: id, cliSessionId: session.cliSessionId, composer: String(composer), questionId, draft: text.trim(), text: (question ? replyQuote(question.text) : '') + text.trim() })
  reply(response, 202, { ok: true })
}

// Claude takes the answer to a question it holds open only in its own card, all parts at once.
async function answerPrompt(response, id, { questionId, answers }) {
  await refresh()
  const session = store.get(id)
  const question = session && heldOpen(session, questionId)
  if (!question) return reply(response, 409, { error: 'Claude is no longer waiting for this answer.' })
  if (!answersFit(question.parts, answers)) return reply(response, 422, { error: 'Pick an answer to every question first.' })
  if (isAnswering(id, questionId)) return reply(response, 409, { error: 'Your answer to this question is already on its way.' })
  await outbox.add({ kind: 'pick', sessionId: id, cliSessionId: session.cliSessionId, composer: questionId, questionId, draft: answers.flat().join(' · '), answers })
  reply(response, 202, { ok: true })
}

const isAnswering = (id, questionId) => outbox.ofSession(id).some((job) => job.questionId === questionId && ['waiting', 'running'].includes(job.state))

function heldOpen(session, questionId) {
  const question = questionsOf(session).find((other) => other.id === questionId)
  const { state, link } = session.summary
  return question?.kind === 'picker' && question.status === 'pending' && state === 'waiting' && link ? question : null
}

// Decided when its turn comes, because the session may have been opened or closed since you sent it.
async function routeOf(job) {
  await refresh()
  const session = store.get(job.sessionId)
  if (!session) throw new SendError('This session is no longer on this computer.')
  const { cliSessionId, cwd, permissionMode, summary: { state, link } } = session
  const target = { link, sessionId: job.sessionId, cliSessionId, background: !job.needsFront }
  if (job.kind === 'pick') {
    return { via: 'app', run: () => {
      const question = heldOpen(session, job.questionId)
      if (!question) throw new SendError('Claude is no longer waiting for this answer.')
      return typist.pick({ ...target, questions: question.parts.map((part, i) => ({ ...part, chosen: job.answers[i] })) }).then(() => markAnswered(job))
    } }
  }
  if (link && !(state === 'closed' && signedIn)) return { via: 'app', run: () => typist.type({ ...target, text: job.text }).then(() => markAnswered(job)) }
  return { via: 'resume', run: () => sender.send(Object.assign(job, { cliSessionId }), { cwd, permissionMode }) }
}

async function markAnswered({ questionId, draft }) {
  if (questionId) await journal.addMarks({ id: questionId, status: 'solved', at: new Date().toISOString(), answer: draft })
}

function changed(response, isChanged) {
  if (isChanged) reply(response, 200, { ok: true })
  else reply(response, 409, { error: 'This reply is already on its way.' })
}

function subscribe(request, response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  response.write('retry: 2000\n\n')
  listeners.add(response)
  request.on('close', () => listeners.delete(response))
}

async function page(response) {
  const html = (await readFile(path.join(ROOT, 'public/index.html'), 'utf8')).replace('{{token}}', TOKEN)
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  })
  response.end(html)
}

async function asset(response, pathname) {
  const content = await readFile(path.join(ROOT, 'public', pathname))
  response.writeHead(200, { 'content-type': `${ASSETS[pathname]}; charset=utf-8`, 'cache-control': 'no-store' })
  response.end(content)
}

async function body(request) {
  let text = ''
  for await (const chunk of request) {
    text += chunk
    if (text.length > 1_000_000) throw new Error('Message too long')
  }
  return JSON.parse(text || '{}')
}

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

await refresh()
await outbox.recover({ follow: sender.follow, wasDelivered })

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error(error)
    if (response.headersSent) response.end()
    else reply(response, 500, { error: error.message })
  })
})
server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${PORT} is taken. The hub may already be running at http://localhost:${PORT}, or start it with PORT=4124 npm start.` : error)
  process.exit(1)
})
server.listen(PORT, '127.0.0.1', () => console.log(`Session hub: http://localhost:${PORT}`))

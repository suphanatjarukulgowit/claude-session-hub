// Sends a message by resuming a closed session with the `claude` command.
//
// A session that is open in the desktop app is refused: two processes writing one transcript split
// the conversation, and the app would not show the message.
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const CLAUDE = process.env.CLAUDE_BIN ?? 'claude'
const PROCESS_POLL_MS = 1000
// With no one to answer a permission prompt, anything these modes would ask about is denied.
const PERMISSION_MODES = new Set(['acceptEdits', 'plan', 'auto'])

// `interrupted` when you did something in the Claude app meanwhile, so that trying again can work.
// `needsFront` when nothing was sent because it takes the Claude app in front.
export class SendError extends Error {
  constructor(message, { interrupted = false, needsFront = false } = {}) {
    super(message)
    this.interrupted = interrupted
    this.needsFront = needsFront
  }
}

// Resolves once Claude is done with the reply, with what went wrong, if anything, and whether the
// reply reached the conversation.
export function createSender({ claude = CLAUDE, journal, isLive, wasDelivered }) {
  const children = new Map()

  async function send(job, { cwd, permissionMode }) {
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new SendError(`The session's folder no longer exists: ${cwd}`)
    if (!(await signedIn())) throw new SendError('The claude command is signed out. Run "claude auth login" in a terminal, then send again.')
    if (await isLive(job.cliSessionId)) throw new SendError('This session is open in the Claude app. Send your reply there.')
    const mode = PERMISSION_MODES.has(permissionMode) ? permissionMode : 'manual'
    const args = ['-p', '--resume', job.cliSessionId, '--permission-mode', mode, '--permission-prompts', 'none', '--output-format', 'json']
    // Detached, so that stopping the hub with Ctrl-C does not take the reply down with it.
    const files = [openSync(outputOf(job), 'w', 0o600), openSync(errorsOf(job), 'w', 0o600)]
    const child = spawn(claude, args, { cwd, env: childEnv(), stdio: ['pipe', ...files], detached: true })
    files.forEach(closeSync)
    children.set(job.sessionId, { pid: child.pid, stopped: false })
    const over = new Promise((resolve) => {
      child.on('error', (error) => resolve(error.message))
      child.on('close', () => resolve(null))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(job.text)
    job.pid = child.pid
    await journal.saveJobs()
    return outcomeOf(job, await over)
  }

  // What claude prints goes to files, not to the hub, so that it can finish without the hub and the
  // next start can still read how it ended.
  const outputOf = (job) => path.join(journal.folder, `reply-${job.sessionId}.out`)
  const errorsOf = (job) => path.join(journal.folder, `reply-${job.sessionId}.err`)

  async function outcomeOf(job, notStarted = null) {
    const stopped = children.get(job.sessionId)?.stopped
    children.delete(job.sessionId)
    const [output, errors] = await Promise.all([outputOf(job), errorsOf(job)].map((file) => readFile(file, 'utf8').catch(() => '')))
    const error = notStarted ?? (stopped ? 'You stopped it.' : failureIn(output, errors))
    return { error, delivered: !error || (await wasDelivered(job)) }
  }

  // Follows a reply the hub started before it was restarted, until its process is gone.
  async function follow(job) {
    // The session check guards against another program that has since been given the same number.
    if (isRunning(job.pid) && (await isLive(job.cliSessionId))) {
      children.set(job.sessionId, { pid: job.pid, stopped: false })
      while (isRunning(job.pid)) await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS))
    }
    return outcomeOf(job)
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
    follow,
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

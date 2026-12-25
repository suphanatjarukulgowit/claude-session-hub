// Sends a message to a session the Claude app has open, through a small helper app that puts it there
// and sends it, or picks the answers to a question Claude holds open there. The helper is an app of
// its own so that the macOS permission to do this goes to it alone, and not to the terminal or app the
// hub was started from.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { SendError } from './send.js'
import { CLAUDE_DIR, DESKTOP_DIR } from './sessions.js'

const run = promisify(execFile)
const SOURCE = fileURLToPath(new URL('../typist/', import.meta.url))
const APP = path.join(SOURCE, 'Claude Hub Typist.app')
// What the Claude app calls its message box.
const MESSAGE_BOX = 'Prompt'
const TIMEOUT_MS = 40_000
const NEEDS_PERMISSION = 'macOS has to allow this once: System Settings, Privacy & Security, Accessibility, then turn on "Claude Hub Typist" and send again. If it is on already, remove it there with the minus button, send again, and turn it on when it is back.'

// What the helper reports when another session or app came to the front. Nothing was sent then, and
// picking the same answers again changes nothing.
const INTERRUPTED = new Set(['session', 'box', 'card', 'stuck'])

export function createTypist({ launch = launchApp } = {}) {
  async function run({ link, sessionId, cliSessionId, background = false }, task) {
    const result = await launch({ link, sessionId, cliSessionId, background, desktopDir: DESKTOP_DIR, liveDir: path.join(CLAUDE_DIR, 'sessions'), ...task })
    if (result.ok) return
    const needsFront = result.code === 'front'
    if (needsFront) console.log(`Could not send in the background: ${result.error}.`)
    throw new SendError(result.code === 'permission' ? NEEDS_PERMISSION : result.error, { interrupted: INTERRUPTED.has(result.code), needsFront })
  }
  // With `background`, the app stays behind the others, or the error says `needsFront`.
  return {
    // Resolves once the message has left the message box.
    type: ({ text, ...session }) => run(session, { text, box: MESSAGE_BOX }),
    // Resolves once Claude has stopped waiting. Each question carries the labels chosen for it.
    pick: ({ questions, ...session }) => run(session, { questions })
  }
}

async function launchApp(job) {
  await build()
  const folder = await mkdtemp(path.join(tmpdir(), 'claude-hub-'))
  const [jobFile, resultFile] = [path.join(folder, 'job.json'), path.join(folder, 'result.json')]
  try {
    await writeFile(jobFile, JSON.stringify(job))
    // Started by `open`, the helper answers for itself when macOS checks the permission.
    const opened = await run('open', ['-W', '-n', '-g', APP, '--args', jobFile, resultFile], { timeout: TIMEOUT_MS }).catch((error) => error)
    // `open` also fails when the helper is done before it starts waiting, so the result decides.
    const result = await readFile(resultFile, 'utf8').catch(() => null)
    if (!result) throw opened instanceof Error ? opened : new Error('it left no result')
    return JSON.parse(result)
  } catch (error) {
    return { ok: false, error: `The helper that types in the Claude app failed: ${error.message}` }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

// Whether the helper was built from the source as it is now. Git gives a file a new date even when it
// ends up the same, so the date counts only for a build that has no note of its source yet.
export async function isBuilt({ source, binary, note }) {
  const changedAt = async (file) => (await stat(file).catch(() => null))?.mtimeMs ?? 0
  if (!(await changedAt(binary))) return false
  const noted = await readFile(note, 'utf8').catch(() => null)
  if (noted !== null) return noted === (await hashOf(source))
  if ((await changedAt(binary)) <= (await changedAt(source))) return false
  await writeFile(note, await hashOf(source))
  return true
}

const hashOf = async (file) => createHash('sha256').update(await readFile(file)).digest('hex')

// macOS ties the permission to this exact build, so it is built again only when its source changed.
async function build() {
  const [source, binary, note] = [path.join(SOURCE, 'main.swift'), path.join(APP, 'Contents/MacOS/main'), path.join(SOURCE, 'built-from.txt')]
  if (await isBuilt({ source, binary, note })) return
  await rm(note, { force: true })
  await mkdir(path.dirname(binary), { recursive: true })
  await copyFile(path.join(SOURCE, 'Info.plist'), path.join(APP, 'Contents/Info.plist'))
  await run('swiftc', ['-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos14.0`, source, '-o', binary])
  await run('codesign', ['--force', '--sign', '-', APP])
  // The permission of the build before would show as given in System Settings, and still be refused.
  await run('tccutil', ['reset', 'Accessibility', 'local.claude-session-hub.typist']).catch(() => {})
  await writeFile(note, await hashOf(source))
}

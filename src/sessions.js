// Reads what the Claude desktop app and Claude Code already keep on disk. Never writes there.
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { readSections } from './sections.js'
import { createTranscript } from './transcript.js'

export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude')
const APP_DIR = path.join(homedir(), 'Library/Application Support/Claude')
export const DESKTOP_DIR = path.join(APP_DIR, 'claude-code-sessions')
const SETTINGS_FILE = path.join(APP_DIR, 'claude_desktop_config.json')
const LIVE_STATES = { busy: 'working', waiting: 'waiting', idle: 'open' }
const CHUNK = 8 * 1024 * 1024

export function createSessionStore({ claudeDir = CLAUDE_DIR, desktopDir = DESKTOP_DIR, settingsFile = SETTINGS_FILE } = {}) {
  const transcripts = new Map()
  const metadata = new Map()
  let sessions = new Map()
  let refreshing = null

  async function load() {
    const [files, desktop, live, sectionOf = () => null] = await Promise.all([
      transcriptFiles(claudeDir), desktopSessions(desktopDir, metadata), liveProcesses(claudeDir), readCached(settingsFile, metadata, readSections)
    ])
    const next = new Map()
    const claimed = new Set()
    for (const meta of desktop) {
      const file = files.get(meta.cliSessionId)
      claimed.add(meta.cliSessionId)
      if (file) next.set(meta.sessionId, await build(meta, file, live, sectionOf))
    }
    for (const [id, file] of files) {
      if (claimed.has(id)) continue
      const session = await build({ sessionId: id, cliSessionId: id }, file, live, sectionOf)
      // A desktop transcript with no metadata belongs to a session deleted in the app.
      if (transcripts.get(file).entrypoint !== 'claude-desktop') next.set(id, session)
    }
    sessions = next
  }

  async function build(meta, file, live, sectionOf) {
    const transcript = await readTranscript(file, meta.sessionId)
    const { needs_action: text, summarizes_uuid: uuid } = meta.postTurnSummary ?? {}
    const notedAt = text && transcript.log.timeOf(uuid)
    const running = live.get(meta.cliSessionId)
    const cwd = meta.cwd ?? transcript.cwd ?? ''
    return {
      transcript: transcript.log,
      action: notedAt ? { id: `${meta.sessionId}:${uuid}`, sessionId: meta.sessionId, at: notedAt, text } : null,
      cwd,
      cliSessionId: meta.cliSessionId,
      permissionMode: meta.permissionMode,
      summary: {
        id: meta.sessionId,
        title: meta.title || transcript.title || transcript.firstPrompt?.slice(0, 80) || 'Untitled session',
        project: projectName(meta.originCwd ?? cwd),
        section: sectionOf(meta.sessionId),
        branch: meta.branch ?? transcript.branch ?? null,
        // A session moved to the top level in the app keeps the link, marked as detached.
        parentId: (!meta.lineageDetached && meta.spawnedFrom?.sessionId) || null,
        archived: Boolean(meta.isArchived),
        lastActivityAt: latest(meta.lastActivityAt && new Date(meta.lastActivityAt).toISOString(), transcript.lastAt),
        state: running ? (LIVE_STATES[running.status] ?? 'open') : 'closed',
        pullRequest: currentPullRequest(meta.prs) ?? transcript.pullRequest ?? null,
        link: meta.sessionId.startsWith('local_') ? `claude://claude.ai/epitaxy/${meta.sessionId}` : null
      }
    }
  }

  async function readTranscript(file, sessionId) {
    const { size } = await stat(file)
    let entry = transcripts.get(file)
    if (!entry || size < entry.offset || entry.sessionId !== sessionId) {
      entry = { sessionId, offset: 0, log: createTranscript(sessionId) }
      transcripts.set(file, entry)
    }
    if (size > entry.offset) await readNewLines(file, entry, size)
    return entry
  }

  return {
    refresh: () => (refreshing ??= load().finally(() => (refreshing = null))),
    all: () => [...sessions.values()],
    get: (id) => sessions.get(id)
  }
}

// Reads only what was appended since the last look; a half-written last line waits for the next one.
async function readNewLines(file, entry, size) {
  const handle = await open(file)
  try {
    let rest = Buffer.alloc(0)
    let position = entry.offset
    while (position < size) {
      const buffer = Buffer.alloc(Math.min(CHUNK, size - position))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (!bytesRead) break
      position += bytesRead
      const data = Buffer.concat([rest, buffer.subarray(0, bytesRead)])
      const end = data.lastIndexOf(10) + 1
      for (const line of data.subarray(0, end).toString('utf8').split('\n')) consume(entry, line, file)
      entry.offset += end
      rest = data.subarray(end)
    }
  } finally {
    await handle.close()
  }
}

function consume(entry, line, file) {
  if (!/"type":\s*"(user|assistant|attachment|custom-title|pr-link)"/.test(line)) return
  let record
  try {
    record = JSON.parse(line)
  } catch {
    return
  }
  if (record.type === 'custom-title') entry.title = record.customTitle
  if (record.type === 'pr-link') entry.pullRequest = { number: record.prNumber, url: record.prUrl }
  if (record.entrypoint) entry.entrypoint ??= record.entrypoint
  if (record.cwd) entry.cwd = record.cwd
  if (record.gitBranch) entry.branch = record.gitBranch
  if (record.type === 'user' || record.type === 'assistant') entry.lastAt = record.timestamp
  try {
    entry.log.push(record)
  } catch (error) {
    // One record in a shape the hub does not know must not take every other session down with it.
    console.error(`Skipped record ${record.uuid} in ${file}:`, error)
  }
  entry.firstPrompt ??= entry.log.messages.find((message) => message.role === 'you')?.text
}

async function transcriptFiles(claudeDir) {
  const root = path.join(claudeDir, 'projects')
  const files = new Map()
  for (const folder of await list(root)) {
    for (const name of await list(path.join(root, folder))) {
      if (name.endsWith('.jsonl')) files.set(name.slice(0, -6), path.join(root, folder, name))
    }
  }
  return files
}

async function desktopSessions(root, cache) {
  const found = []
  for (const account of await list(root)) {
    for (const organization of await list(path.join(root, account))) {
      const folder = path.join(root, account, organization)
      for (const name of await list(folder)) {
        if (!/^local_.*\.json$/.test(name)) continue
        const meta = await readCached(path.join(folder, name), cache)
        // A session cleared in the app has no current transcript until its next message.
        const cliSessionId = meta?.cliSessionId ?? meta?.priorCliSessionIds?.at(-1)
        if (cliSessionId) found.push({ ...meta, cliSessionId })
      }
    }
  }
  return found
}

async function readCached(file, cache, pick = (value) => value) {
  try {
    const { mtimeMs } = await stat(file)
    const cached = cache.get(file)
    if (cached?.mtimeMs === mtimeMs) return cached.value
    const value = pick(JSON.parse(await readFile(file, 'utf8')))
    cache.set(file, { mtimeMs, value })
    return value
  } catch {
    // The app may be rewriting the file; keep the last good copy.
    return cache.get(file)?.value
  }
}

export async function liveProcesses(claudeDir = CLAUDE_DIR) {
  const root = path.join(claudeDir, 'sessions')
  const live = new Map()
  for (const name of await list(root)) {
    if (!name.endsWith('.json')) continue
    try {
      const entry = JSON.parse(await readFile(path.join(root, name), 'utf8'))
      process.kill(entry.pid, 0)
      live.set(entry.sessionId, entry)
    } catch {
      // Left over from a process that has exited.
    }
  }
  return live
}

const latest = (...times) => times.filter(Boolean).sort().at(-1) ?? null

// Same choice as the app's sidebar: the newest open one, else the newest, never a dismissed one.
function currentPullRequest(pullRequests) {
  const linked = pullRequests?.filter((pullRequest) => pullRequest.url && !pullRequest.dismissed) ?? []
  const current = linked.findLast((pullRequest) => pullRequest.state === 'OPEN') ?? linked.at(-1)
  return current && { number: current.prNumber, url: current.url }
}

function projectName(folder) {
  if (folder.includes('/scratch-workspaces/')) return 'No folder'
  return path.basename(folder.split('/.claude/worktrees/')[0]) || 'No folder'
}

async function list(folder) {
  try {
    return await readdir(folder)
  } catch {
    return []
  }
}

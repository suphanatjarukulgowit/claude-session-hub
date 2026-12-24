import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createSessionStore } from '../src/sessions.js'

test('a record in an unknown shape is skipped and reported, and the rest is still read', async (t) => {
  const claudeDir = await mkdtemp(path.join(tmpdir(), 'hub-'))
  t.after(() => rm(claudeDir, { recursive: true }))
  const reported = t.mock.method(console, 'error', () => {})
  const user = (uuid, content, extra) => ({ type: 'user', uuid, timestamp: '2026-01-01T00:00:00.000Z', message: { content }, ...extra })
  const folder = path.join(claudeDir, 'projects', 'p')
  await mkdir(folder, { recursive: true })
  const records = [user('u1', 'first'), user('u2', 'broken', { sentAtMs: 'not a time' }), user('u3', 'last')]
  await writeFile(path.join(folder, 'one.jsonl'), records.map((record) => `${JSON.stringify(record)}\n`).join(''))
  await writeFile(path.join(folder, 'two.jsonl'), `${JSON.stringify(user('u4', 'other session'))}\n`)

  const store = createSessionStore({ claudeDir, desktopDir: path.join(claudeDir, 'none'), settingsFile: path.join(claudeDir, 'none.json') })
  await store.refresh()
  await store.refresh()

  assert.deepEqual(store.get('one').transcript.messages.map((message) => message.text), ['first', 'last'])
  assert.equal(store.get('two').summary.title, 'other session')
  assert.equal(reported.mock.callCount(), 1)
  assert.match(reported.mock.calls[0].arguments[0], /u2 in .*one\.jsonl/)
})

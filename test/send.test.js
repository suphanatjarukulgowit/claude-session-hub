import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createJournal } from '../src/journal.js'
import { createSender, SendError } from '../src/send.js'

async function setUp({ signedIn = true, result = { is_error: false, result: 'ok' }, code = 0, wait = 0, isLive = async () => false, delivered = false } = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), 'hub-'))
  const claude = path.join(folder, 'claude')
  const calls = path.join(folder, 'calls.jsonl')
  await writeFile(claude, `#!${process.execPath}
const fs = require('node:fs')
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: ${signedIn} }, null, 2)); process.exit() }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2).join(' '), text: fs.readFileSync(0, 'utf8'), folder: require('node:path').basename(process.cwd()), ...(${wait} && { pid: process.pid }) }) + '\\n')
setTimeout(() => { console.log(${JSON.stringify(JSON.stringify(result))}); process.exit(${code}) }, ${wait})
`)
  await chmod(claude, 0o755)
  const journal = await createJournal(path.join(folder, 'data'))
  const sender = createSender({ claude, journal, isLive, wasDelivered: async () => delivered })
  const job = { id: 'j', sessionId: 's', cliSessionId: 'abc', draft: '--not a flag', text: '--not a flag', state: 'running' }
  await journal.addJob(job)
  return {
    folder, journal, sender, job, claude,
    send: (options) => sender.send(job, { cwd: folder, permissionMode: 'auto', ...options }),
    calls: async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
  }
}

async function until(check) {
  for (let i = 0; i < 500; i++) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out')
}

test('resumes the session in its own folder with the message on stdin', async () => {
  const { send, calls, folder } = await setUp()
  assert.deepEqual(await send(), { error: null, delivered: true })
  assert.deepEqual(await calls(), [{ args: '-p --resume abc --permission-mode auto --permission-prompts none --output-format json', text: '--not a flag', folder: path.basename(folder) }])
})

test('a session that skips permission prompts in the app does not skip them here', async () => {
  const { send, calls } = await setUp()
  await send({ permissionMode: 'bypassPermissions' })
  assert.match((await calls())[0].args, /--permission-mode manual/)
})

test('starts nothing for a signed-out claude or a session the app has open', async () => {
  for (const options of [{ signedIn: false }, { isLive: async () => true }]) {
    const { send, calls } = await setUp(options)
    await assert.rejects(send(), SendError)
    assert.deepEqual(await calls(), [])
  }
})

test('a stopped reply says so', async () => {
  const { send, sender, calls } = await setUp({ wait: 5000 })
  const over = send()
  await until(async () => (await calls()).length)
  assert.equal(sender.stop('s'), true)
  assert.equal((await over).error, 'You stopped it.')
  assert.equal(sender.stop('s'), false)
})

test('a failed run says why, and whether the message arrived', async () => {
  for (const delivered of [false, true]) {
    const { send } = await setUp({ result: { is_error: true, result: 'Usage limit reached' }, code: 1, delivered })
    assert.deepEqual(await send(), { error: 'Usage limit reached', delivered })
  }
})

test('a reply that outlives the hub is followed to its end by the next one', async () => {
  const { folder, claude, send, calls } = await setUp({ wait: 1000 })
  send()
  await until(async () => (await calls()).length)
  const journal = await createJournal(path.join(folder, 'data'))
  const next = createSender({ claude, journal, isLive: async () => true, wasDelivered: async () => false })
  const job = { sessionId: 's', cliSessionId: 'abc', pid: Number((await calls())[0].pid) }
  const startedAt = Date.now()
  assert.deepEqual(await next.follow(job), { error: null, delivered: true })
  assert.ok(Date.now() - startedAt > 500)
})

test('a reply whose process died with the hub is reported by the next one', async () => {
  const { sender, job } = await setUp()
  assert.match((await sender.follow(job)).error, /without saying how it went/)
})

test('marks and actions survive a restart, and an action is noted once', async () => {
  const { folder, journal } = await setUp()
  await Promise.all([journal.addMarks({ id: 'a', status: 'solved' }), journal.addMarks({ id: 'b', status: 'pending' }), journal.addAction({ id: 'x' }), journal.addAction({ id: 'x' })])
  const restarted = await createJournal(path.join(folder, 'data'))
  assert.deepEqual([restarted.marks.length, restarted.actions.length], [2, 1])
})

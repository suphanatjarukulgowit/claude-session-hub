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
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2).join(' '), text: fs.readFileSync(0, 'utf8'), folder: require('node:path').basename(process.cwd()) }) + '\\n')
setTimeout(() => { console.log(${JSON.stringify(JSON.stringify(result))}); process.exit(${code}) }, ${wait})
`)
  await chmod(claude, 0o755)
  const journal = await createJournal(path.join(folder, 'data'))
  const sender = createSender({ claude, journal, isLive, wasDelivered: async () => delivered })
  return {
    folder, journal, sender,
    send: (extra = {}) => sender.send({ sessionId: 's', cliSessionId: 'abc', cwd: folder, permissionMode: 'auto', draft: '--not a flag', text: '--not a flag', ...extra }),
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
const ended = (sender) => until(() => sender.jobOf('s')?.state !== 'running' && sender.jobOf('s'))

test('resumes the session in its own folder with the message on stdin', async () => {
  const { send, sender, calls, folder } = await setUp()
  await send()
  assert.deepEqual(await ended(sender).then(({ state, delivered }) => ({ state, delivered })), { state: 'done', delivered: true })
  assert.deepEqual(await calls(), [{ args: '-p --resume abc --permission-mode auto --permission-prompts none --output-format json', text: '--not a flag', folder: path.basename(folder) }])
})

test('a session that skips permission prompts in the app does not skip them here', async () => {
  const { send, sender, calls } = await setUp()
  await send({ permissionMode: 'bypassPermissions' })
  await ended(sender)
  assert.match((await calls())[0].args, /--permission-mode manual/)
})

test('starts nothing for a signed-out claude or a session the app has open', async () => {
  for (const options of [{ signedIn: false }, { isLive: async () => true }]) {
    const { send, sender, calls } = await setUp(options)
    await assert.rejects(send(), SendError)
    assert.equal(sender.jobOf('s'), null)
    assert.deepEqual(await calls(), [])
  }
})

test('a session is not resumed twice at once, also while a stopped reply is still ending', async () => {
  const { send, sender, calls } = await setUp({ wait: 5000 })
  const [first, second] = await Promise.allSettled([send(), send()])
  assert.deepEqual([first.status, second.status], ['fulfilled', 'rejected'])
  await until(async () => (await calls()).length)
  sender.stop('s')
  await assert.rejects(send(), SendError)
  assert.equal((await ended(sender)).state, 'failed')
  assert.equal((await calls()).length, 1)
})

test('a failed run keeps the text and says why, and whether the message arrived', async () => {
  for (const delivered of [false, true]) {
    const { send, sender } = await setUp({ result: { is_error: true, result: 'Usage limit reached' }, code: 1, delivered })
    await send()
    const job = await ended(sender)
    assert.deepEqual([job.state, job.error, job.delivered, job.draft], ['failed', 'Usage limit reached', delivered, '--not a flag'])
  }
})

test('a reply whose process died with the hub is reported on the next start, with its text', async () => {
  const { folder, journal } = await setUp()
  await journal.putJob({ sessionId: 's', cliSessionId: 'abc', state: 'running', draft: 'yes', text: 'yes', startedAt: '2026-01-01T00:00:00.000Z' })
  const restarted = await createJournal(path.join(folder, 'data'))
  const sender = createSender({ journal: restarted, isLive: async () => false, wasDelivered: async () => false })
  await sender.recover()
  assert.deepEqual([(await ended(sender)).state, sender.jobOf('s').draft], ['failed', 'yes'])
})

test('a reply that outlives the hub is followed to its end by the next one, and blocks a second send', async () => {
  const { folder, send } = await setUp({ wait: 1500 })
  await send()
  const restarted = await createJournal(path.join(folder, 'data'))
  const sender = createSender({ claude: path.join(folder, 'claude'), journal: restarted, isLive: async () => true, wasDelivered: async () => false })
  await sender.recover()
  assert.equal(sender.jobOf('s').state, 'running')
  await assert.rejects(sender.send({ sessionId: 's', cliSessionId: 'abc', cwd: folder, draft: 'x', text: 'x' }), /still working/)
  assert.deepEqual([(await ended(sender)).state, sender.jobOf('s').delivered], ['done', true])
})

test('marks and actions survive a restart, and an action is noted once', async () => {
  const { folder, journal } = await setUp()
  await Promise.all([journal.addMarks({ id: 'a', status: 'solved' }), journal.addMarks({ id: 'b', status: 'pending' }), journal.addAction({ id: 'x' }), journal.addAction({ id: 'x' })])
  const restarted = await createJournal(path.join(folder, 'data'))
  assert.deepEqual([restarted.marks.length, restarted.actions.length], [2, 1])
})

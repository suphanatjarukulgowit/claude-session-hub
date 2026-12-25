import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createJournal } from '../src/journal.js'
import { createOutbox } from '../src/outbox.js'
import { SendError } from '../src/send.js'

// Replies to sessions named app… go through the Claude app; each ends when the test says so.
async function setUp({ folder, isQuiet } = {}) {
  folder ??= await mkdtemp(path.join(tmpdir(), 'hub-'))
  const journal = await createJournal(folder)
  const started = []
  const ends = new Map()
  const run = (job) => new Promise((resolve, reject) => {
    started.push(job.draft)
    ends.set(job.draft, { resolve, reject })
  })
  const outbox = createOutbox({ journal, isQuiet, routeOf: async (job) => ({ via: job.sessionId.startsWith('app') ? 'app' : 'resume', run }) })
  return {
    folder, journal, outbox, started,
    add: (sessionId, draft) => outbox.add({ sessionId, draft, composer: draft }),
    end: (draft, outcome) => ends.get(draft).resolve(outcome),
    refuse: (draft, message, options) => ends.get(draft).reject(new SendError(message, options)),
    job: (draft) => journal.jobs.find((job) => job.draft === draft),
    settled: () => new Promise((resolve) => setTimeout(resolve, 60))
  }
}

test('replies to one session go in order, each after the one before is over', async () => {
  const { add, end, started, settled } = await setUp()
  await add('s', 'one')
  await add('s', 'two')
  await settled()
  assert.deepEqual(started, ['one'])
  end('one')
  await settled()
  assert.deepEqual(started, ['one', 'two'])
})

test('closed sessions do not wait for each other, and the app takes one reply at a time', async () => {
  const { add, end, started, settled } = await setUp()
  for (const [session, draft] of [['app1', 'a'], ['app2', 'b'], ['s1', 'c'], ['s2', 'd']]) await add(session, draft)
  await settled()
  assert.deepEqual(started, ['a', 'c', 'd'])
  end('a')
  await settled()
  assert.deepEqual(started, ['a', 'c', 'd', 'b'])
})

test('a reply goes out while you are busy, and waits for a pause only when it needs the app in front', async () => {
  let quiet = false
  const { add, refuse, end, job, started, settled } = await setUp({ isQuiet: async () => quiet })
  await add('app1', 'a')
  await settled()
  assert.deepEqual(started, ['a'])
  refuse('a', 'no row', { needsFront: true })
  await add('app2', 'b')
  await settled()
  assert.deepEqual([job('a').state, job('a').needsFront, job('a').attempts], ['waiting', true, 0])
  assert.deepEqual(started, ['a', 'b'])
  end('b')
  quiet = true
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.deepEqual(started, ['a', 'b', 'a'])
  refuse('a', 'still no row', { needsFront: true })
  await settled()
  assert.equal(job('a').state, 'failed')
})

test('a reply that did not arrive is kept with its reason, lets the next one go, and can be tried again', async () => {
  const { add, end, refuse, job, outbox, started, settled } = await setUp()
  await add('s', 'one')
  await add('s', 'two')
  await settled()
  refuse('one', 'no')
  await settled()
  assert.deepEqual([job('one').state, job('one').error, job('one').delivered], ['failed', 'no', false])
  assert.deepEqual(started, ['one', 'two'])
  end('two')
  await add('s', 'three')
  assert.ok(job('one'))
  assert.equal(await outbox.retry(job('one').id), true)
  end('three')
  await settled()
  assert.deepEqual(started, ['one', 'two', 'three', 'one'])
})

test('a reply you interrupted in the app is tried again by itself, but not forever', async () => {
  const { add, refuse, job, started, settled } = await setUp()
  await add('app1', 'one')
  for (let i = 1; i <= 4; i++) {
    await settled()
    assert.equal(started.length, i)
    refuse('one', 'moved', { interrupted: true })
  }
  await settled()
  assert.deepEqual([job('one').state, job('one').error, started.length], ['failed', 'moved', 4])
})

test('a reply can be taken back until it is on its way', async () => {
  const { add, job, outbox, started, settled, end } = await setUp()
  await add('s', 'one')
  await add('s', 'two')
  await settled()
  assert.equal(await outbox.remove(job('one').id), false)
  assert.equal(await outbox.remove(job('two').id), true)
  end('one')
  await settled()
  assert.deepEqual(started, ['one'])
})

test('after a restart nothing is sent by itself, and a resumed session is followed', async () => {
  const before = await setUp()
  for (const [session, draft] of [['s', 'resumed'], ['s', 'later'], ['app1', 'typed'], ['app2', 'arrived']]) await before.add(session, draft)
  await before.settled()
  before.job('arrived').state = 'running'
  before.job('arrived').via = 'app'
  await before.journal.saveJobs()
  const { outbox, job, started, settled } = await setUp({ folder: before.folder })
  await outbox.recover({ follow: async () => ({ error: null, delivered: true }), wasDelivered: async ({ draft }) => draft === 'arrived' })
  await settled()
  const states = Object.fromEntries(['resumed', 'later', 'typed', 'arrived'].map((draft) => [draft, job(draft).state]))
  assert.deepEqual(states, { resumed: 'done', later: 'failed', typed: 'failed', arrived: 'done' })
  assert.match(job('later').error, /before this was sent/)
  assert.match(job('typed').error, /Check the chat/)
  assert.deepEqual(started, [])
})

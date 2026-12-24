import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SendError } from '../src/send.js'
import { createTypist } from '../src/typist.js'

const message = { text: 'yes', link: 'claude://claude.ai/epitaxy/local_1', sessionId: 'local_1', cliSessionId: 'abc' }

test('hands the message and its session to the helper', async () => {
  const jobs = []
  await createTypist({ launch: async (job) => jobs.push(job) && { ok: true } }).type(message)
  assert.equal(jobs.length, 1)
  assert.deepEqual({ ...message, ...jobs[0] }, jobs[0])
})

test('hands the chosen answers to the helper, and no message to type', async () => {
  const jobs = []
  const { text, ...session } = message
  const questions = [{ text: 'Which?', multiSelect: false, options: [{ label: 'A' }], chosen: ['A'] }]
  await createTypist({ launch: async (job) => jobs.push(job) && { ok: true } }).pick({ ...session, questions })
  assert.deepEqual(jobs[0].questions, questions)
  assert.equal('text' in jobs[0], false)
})

test('a refused message says why, and names the macOS setting when that is what is missing', async () => {
  const refuse = (result) => createTypist({ launch: async () => ({ ok: false, ...result }) }).type(message)
  await assert.rejects(refuse({ code: 'draft', error: 'There is already text.' }), { constructor: SendError, message: 'There is already text.' })
  await assert.rejects(refuse({ code: 'permission', error: 'x' }), /Accessibility/)
})

test('one message is typed at a time, and a failed one does not block the next', async () => {
  let fail
  const typist = createTypist({ launch: () => new Promise((resolve) => (fail = () => resolve({ ok: false, error: 'no' }))) })
  const first = typist.type(message)
  await assert.rejects(typist.type(message), /still sending/)
  fail()
  await assert.rejects(first, /no/)
  const next = typist.type(message)
  fail()
  await assert.rejects(next, /^SendError|no/)
})

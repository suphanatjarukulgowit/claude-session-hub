import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { SendError } from '../src/send.js'
import { createTypist, isBuilt } from '../src/typist.js'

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

test('says when the app has to come to the front, which is not a failure to show', async (t) => {
  t.mock.method(console, 'log', () => {})
  const jobs = []
  const { type } = createTypist({ launch: async (job) => jobs.push(job) && { ok: false, code: 'front', error: 'no row' } })
  await assert.rejects(type({ ...message, background: true }), { needsFront: true, interrupted: false })
  assert.equal(jobs[0].background, true)
})

test('says whether you interrupted it, which is when trying again can work', async () => {
  const refuse = (code) => createTypist({ launch: async () => ({ ok: false, code, error: 'x' }) }).type(message)
  await assert.rejects(refuse('session'), { interrupted: true })
  for (const code of ['draft', 'paste', 'return', 'permission']) await assert.rejects(refuse(code), { interrupted: false })
})

test('the helper is built again when its source says something else, not when it only has a new date', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'hub-'))
  t.after(() => rm(folder, { recursive: true }))
  const [source, binary, note] = ['main.swift', 'main', 'note'].map((name) => path.join(folder, name))
  const files = { source, binary, note }
  await writeFile(source, 'one')
  assert.equal(await isBuilt(files), false)
  await writeFile(binary, '')
  await utimes(source, 1, 1)
  assert.equal(await isBuilt(files), true)
  await utimes(source, 1e10, 1e10)
  assert.equal(await isBuilt(files), true)
  await writeFile(source, 'two')
  await utimes(source, 1, 1)
  assert.equal(await isBuilt(files), false)
})

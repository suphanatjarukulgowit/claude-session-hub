import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replyQuote, resolveQuestions, similarity, yesOrNo, answersFit } from '../src/questions.js'
import { closingQuestion, createTranscript } from '../src/transcript.js'

let clock = 0
const time = (seconds) => new Date(seconds * 1000).toISOString()
const next = () => ({ uuid: `u${++clock}`, timestamp: time(clock), entrypoint: 'claude-desktop' })
const says = (text, stop = 'end_turn') => ({ ...next(), type: 'assistant', message: { stop_reason: stop, content: [{ type: 'text', text }] } })
const uses = (name, input, id = `t${++clock}`) => ({ ...next(), type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } })
const human = (text, extra = {}) => ({ ...next(), type: 'user', origin: { kind: 'human' }, message: { content: text }, ...extra })
const autoFix = () => ({ ...next(), type: 'user', promptSource: 'sdk', message: { content: '<ci-monitor-event>"Auto-fix" CI failed</ci-monitor-event>' } })
const result = (id, extra = {}) => ({ ...next(), type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...extra }] } })
const box = (ask, id) => uses('mcp__ccd_turn__wrap_up', { recap: 'r', ask, actions: [{ label: 'Yes' }, { label: 'No' }] }, id)
const boxWith = (ask, ...labels) => uses('mcp__ccd_turn__wrap_up', { ask, actions: labels.map((label) => ({ label })) })
const picker = (question, id) => uses('AskUserQuestion', { questions: [{ question, options: [{ label: 'A', description: 'd' }] }] }, id)
const idOf = (record) => `s:${record.uuid}`

function resolve(records, notes) {
  const transcript = createTranscript('s')
  records.forEach((record) => transcript.push(record))
  return resolveQuestions(transcript.events, notes)
}
const pending = (records, notes) => resolve(records, notes).filter((question) => question.status === 'pending').map((question) => question.text)

test('an Auto-fix turn after a question leaves it pending', () => {
  const [question] = resolve([human('go'), says('Done.\n\nShould I merge it?'), autoFix(), says('CI is green again.')])
  assert.equal(question.status, 'pending')
  assert.equal(question.autoTurnsSince, 1)
})

test('a message from the user solves the newest question and keeps their words', () => {
  const questions = resolve([says('Rename the old column?'), autoFix(), says('Drop the unused index?'), human('yes drop')])
  assert.deepEqual(questions.map(({ status, answer }) => [status, answer]), [['pending', null], ['solved', 'yes drop']])
})

test('a quoted reply solves the question it quotes, behind the notes the app adds', () => {
  const text = `<system-reminder>\nLinked sessions now\n</system-reminder>\n${replyQuote('Rename the old column?')}yes`
  const questions = resolve([says('Rename the old column?'), autoFix(), says('Drop the unused index?'), human(text)])
  assert.deepEqual(questions.map(({ status, answer }) => [status, answer]), [['solved', 'yes'], ['pending', null]])
})

test('a long question is quoted whole, and also recognised by the shorter quote of earlier versions', () => {
  const long = `Should I ${'really '.repeat(40)}rename the old column, or keep it?`
  assert.ok(replyQuote(long).includes('or keep it?'))
  for (const quote of [replyQuote(long), `Re your question: "${long.slice(0, 200)}"\n\n`]) {
    assert.deepEqual(resolve([says(long), autoFix(), says('Drop the unused index?'), human(`${quote}yes`)]).map(({ answer }) => answer), ['yes', null])
  }
})

test('two quoted replies in one message solve both questions', () => {
  const text = `${replyQuote('Rename the old column?')}yes\n${replyQuote('Drop the unused index?')}no`
  assert.deepEqual(resolve([says('Rename the old column?'), says('Drop the unused index?'), human(text)]).map(({ answer }) => answer), ['yes', 'no'])
})

test('a quote of a question that is already solved leaves the others alone', () => {
  const records = [says('Rename the old column?'), human('yes'), says('Drop the unused index?'), human(`${replyQuote('Rename the old column?')}yes`)]
  assert.deepEqual(pending(records), ['Drop the unused index?'])
})

test('a message typed while Claude works answers what was asked before it, not after', () => {
  const queued = (sentAt) => ({ ...next(), type: 'attachment', attachment: { type: 'queued_command', prompt: 'yes', origin: { kind: 'human' }, timestamp: sentAt } })
  const early = says('Merge the first branch?')
  assert.deepEqual(pending([early, autoFix(), queued(time(clock))]), [])
  const late = says('Merge the second branch?')
  assert.deepEqual(pending([late, queued(time(clock - 5))]), ['Merge the second branch?'])
})

test('a shell line or slash command answers nothing', () => {
  assert.deepEqual(pending([says('Merge it?'), human('<bash-input>git status</bash-input>'), human('<command-name>/model</command-name>')]), ['Merge it?'])
})

test('asking the same thing again keeps one pending question under its first id', () => {
  const first = says('Should I rebase #841 onto `ce70f912f3` now?')
  const questions = resolve([first, autoFix(), says('Still waiting on you: should I rebase #841 onto `cf78ad712b` now?')])
  assert.equal(questions.length, 1)
  assert.equal(questions[0].id, idOf(first))
  assert.equal(questions[0].timesAsked, 2)
})

test('questions that name other pull requests or tickets, or are too short to compare, stay apart', () => {
  assert.equal(similarity('Rebase #919 onto the new head and push it?', 'Rebase #841 onto the new head and push it?'), 0)
  assert.equal(similarity('Push the fix to the WEB-416 branch?', 'Push the fix to the WEB-417 branch?'), 0)
  assert.equal(similarity('A, B or C?', 'Q5: A, B or C?'), 0)
})

test('the next-step box is one question even when the closing text repeats it', () => {
  const questions = resolve([box('Post the review?'), says('Review drafted.\n\nShall I send it to GitHub?')])
  assert.deepEqual(questions.map(({ text, options }) => [text, options]), [['Post the review?', [{ label: 'Yes' }, { label: 'No' }]]])
})

test('the question picker is solved by its answer, not by a cancelled call', () => {
  assert.deepEqual(pending([picker('Which base?', 'p1'), result('p1', { is_error: true })]), ['Which base?'])
  assert.deepEqual(pending([picker('Which base?', 'p2'), result('p2')]), [])
})

test('a question that ends the turn after an answered picker is kept', () => {
  assert.deepEqual(pending([picker('Which base?', 'p3'), result('p3'), says('Done.\n\nShould I force-push it?')]), ['Should I force-push it?'])
})

test('a question Claude asks itself mid-turn is not one for the user', () => {
  assert.deepEqual(pending([says('Which layer owns this?', 'tool_use')]), [])
})

test('after a question is marked solved by hand, the next reply goes to the one still open', () => {
  const [a, b] = [says('Rename the old column?'), says('Drop the unused index?')]
  const marks = [{ id: idOf(b), status: 'solved', at: time(++clock) }]
  assert.deepEqual(pending([a, b, human('yes')], { marks }), [])
})

test('a question moved back to pending can be answered again', () => {
  const [a, reply, b] = [says('Rename the old column?'), human('yes'), says('Drop the unused index?')]
  const marks = [{ id: idOf(a), status: 'pending', at: time(++clock) }]
  assert.deepEqual(pending([a, reply, b], { marks }), ['Rename the old column?', 'Drop the unused index?'])
  assert.deepEqual(pending([a, reply, b, human(`${replyQuote('Rename the old column?')}no`)], { marks }), ['Drop the unused index?'])
})

test('a noted action stays pending through automatic turns and ends with a reply', () => {
  const stopped = says('Blocked on sign-in.')
  const actions = [{ id: idOf(stopped), at: stopped.timestamp, text: 'sign in' }]
  const records = [stopped, autoFix(), says('Should I merge the branch?')]
  assert.deepEqual(pending(records, { actions }), ['sign in', 'Should I merge the branch?'])
  assert.deepEqual(pending([stopped, human('done')], { actions }), [])
})

test('a noted action adds nothing to a turn that already asked', () => {
  const asked = says('Post it?')
  assert.deepEqual(pending([asked], { actions: [{ id: `${idOf(asked)}-note`, at: asked.timestamp, text: 'decide on posting' }] }), ['Post it?'])
})

test('closingQuestion finds what a turn leaves open', () => {
  assert.equal(closingQuestion('Done.\n\n**Post it to the pull request?**'), 'Post it to the pull request?')
  assert.equal(closingQuestion('**Needed from you**\n\n- Which ticket should it name?\n- Do you want Tony to review it?\n\nI will wait.'), '- Which ticket should it name?\n- Do you want Tony to review it?')
  assert.equal(closingQuestion('A renames it, B drops it.\n\nA or B?'), 'A renames it, B drops it.\n\nA or B?')
  assert.equal(closingQuestion('Why? Because.\n\nOne.\n\nTwo.\n\nAll done.'), null)
  assert.equal(closingQuestion('The page now says "Discard edits?" on leave.\n\nAll done.'), null)
  assert.equal(closingQuestion('Draft for Andy:\n\n```\nCan we merge?\n```\n\nCopy it.'), null)
})

test('yes and no are offered only when they answer the question', () => {
  const labels = (text) => yesOrNo(text).map(({ label }) => label)
  assert.deepEqual(labels('Should I force-push it?'), ['Yes', 'No'])
  assert.deepEqual(labels("I'd say yes to both:\n\n1. Should a correction use a month?\n2. Should it get its own ticket?"), ['Yes to all', 'No to all'])
  assert.deepEqual(labels('Rebase #841 now, or wait?'), [])
  assert.deepEqual(labels('Which ticket should it name?'), [])
  assert.deepEqual(labels('sign in'), [])
})

test('a click on an answer button solves the question that has the button, not the newest one', () => {
  const records = [boxWith('Mark #986 ready for review now?', 'Keep as draft', 'Mark ready'), autoFix(), says('Should I rebase #967 onto the new head?'), human('Mark ready')]
  assert.deepEqual(pending(records), ['Should I rebase #967 onto the new head?'])
})

test('a reply goes to the question asked last, also when it was first asked long ago', () => {
  const records = [says('Should I rebase #841 onto `ce70f912f3` and push it?'), autoFix(), says('Is the Save question settled?'), autoFix(), says('Should I rebase #841 onto `cf78ad712b` and push it?'), human('Yes, both')]
  assert.deepEqual(pending(records), ['Is the Save question settled?'])
})

test('a question asked again in other words is one question, and keeps its buttons', () => {
  const again = 'Do you want me to mark pull request 986 ready for review now, or keep it as a draft until the design is settled?'
  const questions = resolve([boxWith('Mark #986 ready for review now?', 'Keep as draft', 'Mark ready'), autoFix(), says(again)])
  assert.equal(questions.length, 1)
  assert.deepEqual(questions[0].options.map(({ label }) => label), ['Keep as draft', 'Mark ready'])
})

test('a summary of open questions is solved once each of them is answered', () => {
  const summary = says('#982 still waits for your two answers:\n\n1. Should a correction also use a month that only the draft names?\n2. Should picking the position automatically get its own ticket?')
  const first = [summary, autoFix(), boxWith('Should a correction also use a month that only the draft names?', 'Yes, read the text', 'No'), human('Yes, read the text')]
  assert.equal(pending(first).length, 1)
  assert.deepEqual(pending([...first, boxWith('Should picking the position automatically get its own ticket?', 'Yes, own ticket', 'No'), human('Yes, own ticket')]), [])
})

test('an answer also settles another open question about the same pull request in other words', () => {
  const older = 'Should I move #841 and #919 onto #933, or keep #841 on #883?'
  const newer = () => boxWith('Move #841 onto #933 (and #919 with it) for the one-line stack?', 'Move them', 'Keep them')
  assert.deepEqual(pending([says(older), autoFix(), newer(), human('Move them')]), [])
  const other = 'Should I run the checks on #919 and push it?'
  assert.deepEqual(pending([says(other), autoFix(), newer(), human('Move them')]), [other])
})

test('an answer the hub sent in the app counts before the busy session writes it down', () => {
  const asked = says('Rename the old column?')
  const marks = [{ id: idOf(asked), status: 'solved', at: time(++clock), answer: 'yes' }]
  const [question] = resolve([asked, autoFix()], { marks })
  assert.deepEqual([question.status, question.solvedBy, question.answer], ['solved', 'reply', 'yes'])
  const other = says('Drop the unused index?')
  assert.deepEqual(pending([asked, other, human(`${replyQuote('Rename the old column?')}yes`)], { marks }), ['Drop the unused index?'])
})

test('answers fit only when every part has a known choice, and one unless it takes several', () => {
  const parts = [{ options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }, { options: [{ label: 'C' }, { label: 'D' }], multiSelect: true }]
  assert.equal(answersFit(parts, [['A'], ['C', 'D']]), true)
  for (const wrong of [undefined, [['A']], [['A'], []], [['A', 'B'], ['C']], [['A'], ['E']], [['A'], ['C', 'C']], ['A', 'C']]) assert.equal(answersFit(parts, wrong), false)
})

test("one of the app's own buttons, which has no label, is named after what it does", () => {
  const asked = uses('mcp__ccd_turn__wrap_up', { ask: 'Open the pull request?', actions: [{ action: 'create_pr' }, { label: 'Not yet' }] })
  assert.deepEqual(resolve([asked])[0].options.map(({ label }) => label), ['Create pr', 'Not yet'])
})

test('a question box or picker with malformed input does not stop the reading', () => {
  const malformed = [
    uses('mcp__ccd_turn__wrap_up', { ask: 'Merge the first one?', actions: '[{"label":"Yes"}]' }),
    uses('mcp__ccd_turn__wrap_up', { ask: 'Delete the old branch?', actions: [{}, null, 'Yes', { label: 'Delete' }] }),
    uses('AskUserQuestion', { questions: [null, 'Which?', { question: 'Which colour?', options: '["Red"]' }] }),
    uses('AskUserQuestion', null),
    uses(undefined, {})
  ]
  assert.deepEqual(resolve(malformed).map(({ text, options }) => [text, options]), [
    ['Merge the first one?', []],
    ['Delete the old branch?', [{ label: 'Delete' }]],
    ['Which colour?', []]
  ])
})

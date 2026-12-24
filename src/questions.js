// Decides which questions are pending, by replaying one timeline: what Claude asked, what the user
// answered, the marks they set by hand and the actions the app noted.
//
// Only the user solves a question. Auto-fix events, other sessions and background tasks also start
// turns, and those are the turns that bury a question.

const STOPWORDS = new Set(
  'a an and are as at be by do does for from i in is it its me my now of on or should so that the their them then this to want we which with you your'.split(' ')
)
const SAME_QUESTION = 0.5
const SAME_SUBJECT = 0.4
// A wrong match hides a question, so "A, B or C?" is too short to match another one.
const MIN_SHARED_WORDS = 3

export const REPLY_PREFIX = 'Re your question: '

// Goes in front of a reply, so that both Claude and the hub can tell which question it answers.
export function replyQuote(question) {
  return `${REPLY_PREFIX}"${oneLine(question)}"\n\n`
}

// One list of chosen labels for each part, with a single label unless the part takes several.
export function answersFit(parts, answers) {
  return Array.isArray(answers) && answers.length === parts.length && parts.every(({ options, multiSelect }, i) => {
    const chosen = answers[i]
    const isKnown = (label) => options.some((option) => option.label === label)
    return Array.isArray(chosen) && chosen.length > 0 && (multiSelect || chosen.length === 1) && new Set(chosen).size === chosen.length && chosen.every(isKnown)
  })
}

const oneLine = (text) => text.trim().replace(/\s+/g, ' ')

export function resolveQuestions(events, { marks = [], actions = [] } = {}) {
  const questions = []
  let turn = 0
  let autoTurns = 0
  let lastAskedTurn = null

  // A click on an answer button sends its words, so those name the question. Any other message
  // answers what Claude had asked last when it was sent.
  function questionFor(text, sentAt) {
    const lastAsked = (question) => question.askTimes.findLast((time) => time <= sentAt)
    const open = questions.filter((question) => isPending(question) && lastAsked(question)).sort((a, b) => lastAsked(a).localeCompare(lastAsked(b)))
    return open.findLast((question) => question.options.some(({ label }) => sameWords(label, text))) ?? open.at(-1)
  }

  // An answer also settles its place in a summary such as "two answers are still open: 1. … 2. …".
  function answered(question, solvedBy, at, answer) {
    if (!question || !isPending(question)) return
    solve(question, solvedBy, at, answer)
    for (const other of questions) if (isSettledBy(other, question)) solve(other, solvedBy, at, answer)
    for (const summary of questions.filter(isPending)) {
      const items = askedIn(summary.text)
      if (items.length < 2) continue
      for (const item of items) if (isRepeat(question, { text: item, options: [] })) summary.answeredItems.add(item)
      if (items.every((item) => summary.answeredItems.has(item))) solve(summary, solvedBy, at, answer)
    }
  }

  const handlers = {
    turn({ by }) {
      turn += 1
      if (by === 'auto') autoTurns += 1
    },
    ask(event) {
      lastAskedTurn = turn
      if (questions.some((question) => question.askIds.includes(event.id))) return
      const { id, at, kind, text, options, parts } = event
      const latest = { latestId: id, at, kind, text, options, parts }
      const repeated = questions.findLast((question) => isPending(question) && isRepeat(question, event))
      if (repeated) {
        repeated.askIds.push(id)
        repeated.askTimes.push(at)
        repeated.texts.push(text)
        // Asked again in plain text, it keeps the buttons it had.
        Object.assign(repeated, latest, options.length ? {} : { options: repeated.options, parts: repeated.parts })
      } else {
        questions.push({ id, askIds: [id], askTimes: [at], texts: [text], answeredItems: new Set(), firstAskedAt: at, autoTurnsBefore: autoTurns, status: 'pending', solvedBy: null, solvedAt: null, answer: null, ...latest })
      }
    },
    // The app notes an action for turns that asked something too; then the question already says it.
    action(event) {
      if (lastAskedTurn !== turn) handlers.ask({ kind: 'action', options: [], parts: [], ...event })
    },
    picked({ id, at, answer }) {
      turn += 1
      answered(questions.find((question) => question.askIds.includes(id)), 'picker', at, answer)
    },
    reply({ at, sentAt, text }) {
      turn += 1
      const quoted = text.split(REPLY_PREFIX).slice(1)
      if (!quoted.length) answered(questionFor(text, sentAt), 'reply', at, text)
      // A quote that matches no open question answers nothing else either.
      for (const part of quoted) {
        const question = questions.findLast((other) => isPending(other) && other.texts.some((asked) => part.startsWith(quoteStart(asked))))
        answered(question, 'reply', at, part.split('\n\n').slice(1).join('\n\n').trim())
      }
    },
    mark({ id, status, at, answer }) {
      const question = questions.find((other) => other.askIds.includes(id))
      if (!question || question.status === status) return
      // An answer the hub put in the app counts at once; a busy session writes it down only later.
      if (status === 'solved' && answer) answered(question, 'reply', at, answer)
      else if (status === 'solved') solve(question, 'hand', at)
      else Object.assign(question, { status, solvedBy: null, solvedAt: null, answer: null })
    }
  }

  for (const event of timeline(events, [...actions.map((action) => ({ ...action, type: 'action' })), ...marks.map((mark) => ({ ...mark, type: 'mark' }))])) handlers[event.type](event)
  return questions.map(({ autoTurnsBefore, texts, askTimes, answeredItems, ...question }) => ({ ...question, timesAsked: texts.length, autoTurnsSince: autoTurns - autoTurnsBefore }))
}

function* timeline(events, notes) {
  const waiting = notes.toSorted((a, b) => a.at.localeCompare(b.at))
  for (const event of events) {
    while (waiting.length && waiting[0].at < event.at) yield waiting.shift()
    yield event
  }
  yield* waiting
}

const NEEDS_WORDS = /\b(what|which|who|whom|whose|when|where|why|how|or)\b/i

// Buttons for a question Claude asked in plain text, when a yes or a no answers it.
export function yesOrNo(text) {
  const asked = askedIn(text.replace(/`[^`]*`/g, ' '))
  if (!asked.length || asked.some((sentence) => NEEDS_WORDS.test(sentence))) return []
  return (asked.length > 1 ? ['Yes to all', 'No to all'] : ['Yes', 'No']).map((label) => ({ label }))
}

const askedIn = (text) => text.split(/(?<=[.!?:])\s+|\n/).map((sentence) => sentence.trim()).filter((sentence) => sentence.endsWith('?'))

const sameWords = (a, b) => plainWords(a) === plainWords(b)
const plainWords = (text) => oneLine(text).toLowerCase().replace(/[.!]+$/, '')

const isPending = (question) => question.status === 'pending'

// Enough of a quote to recognise it by. Earlier versions of the hub cut long questions here.
const QUOTE_START = 200
const quoteStart = (text) => `"${oneLine(text)}"`.slice(0, QUOTE_START + 1)

function solve(question, solvedBy, at, answer = null) {
  if (question && isPending(question)) Object.assign(question, { status: 'solved', solvedBy, solvedAt: at, answer: answer?.slice(0, 600) ?? null })
}

// "Mark #986 ready?" with the buttons "Mark ready" and "Keep as draft" asks the same as "mark pull
// request 986 ready, or keep it as a draft?", which only the buttons show.
function isRepeat(asked, again) {
  return Math.max(similarity(asked.text, again.text), overlap(allWords(asked), allWords(again))) >= SAME_QUESTION
}

// Another open question about the same pull request or ticket, in other words, is settled by the same
// answer. It may name others on the side, so only the first one named has to match.
function isSettledBy(other, answeredQuestion) {
  const [left, right] = [allWords(other), allWords(answeredQuestion)]
  const subject = firstReference(left)
  return Boolean(subject) && subject === firstReference(right) && shareOf(left, right) >= SAME_SUBJECT
}

export function similarity(a, b) {
  return overlap(tokens(askingPart(a)), tokens(askingPart(b)))
}

function overlap(left, right) {
  return references(left) === references(right) ? shareOf(left, right) : 0
}

function shareOf(left, right) {
  const shared = [...left].filter((word) => right.has(word)).length
  return shared < MIN_SHARED_WORDS ? 0 : shared / (left.size + right.size - shared)
}

const allWords = ({ text, options }) => new Set([...tokens(askingPart(text)), ...options.flatMap(({ label }) => [...tokens(label)])])

// A repeat often opens with "Still waiting on you:", which says nothing about what is asked.
function askingPart(text) {
  const last = text.trim().split(/(?<=[.!?:])\s+/).at(-1)
  const asksOnce = text.split('?').length === 2
  return asksOnce && tokens(last).size >= MIN_SHARED_WORDS ? last : text
}

// Pull requests (#841) and tickets (WEB-416).
const isReference = (word) => /^(#\d+|[a-z]+-\d+)$/.test(word)
const references = (words) => [...words].filter(isReference).sort().join()
const firstReference = (words) => [...words].find(isReference)

// Commit hashes change on every push, so "rebase onto abc1234?" and "rebase onto def5678?" match.
function tokens(text) {
  return new Set(
    text
      .toLowerCase()
      .replace(/\b(?:pull request|pr) #?(?=\d)/g, '#')
      .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, ' ')
      .match(/[#\p{L}\p{M}\p{N}_-]+/gu)
      ?.filter((word) => !STOPWORDS.has(word)) ?? []
  )
}

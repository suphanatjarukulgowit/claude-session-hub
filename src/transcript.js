// Reads the records of one transcript into chat messages and the events that decide its questions.
import { REPLY_PREFIX } from './questions.js'

const TAIL_PARAGRAPHS = 3
// "A, B or C?" says nothing without the paragraph before it.
const SHORT_QUESTION = 16
const ENDS_IN_QUESTION = /\?[*_`"'”’)\s]*$/

export function createTranscript(sessionId) {
  const messages = []
  const events = []
  const times = new Map()
  let askedInBox = false

  function startTurn(event) {
    askedInBox = false
    events.push(event)
  }

  function ask(key, at, question) {
    // The closing text usually repeats what the next-step box or the picker asks.
    if (question.kind !== 'closing') askedInBox = true
    events.push({ type: 'ask', id: `${sessionId}:${key}`, at, options: [], parts: [], ...question })
  }

  function onAssistant(record) {
    const at = record.timestamp
    times.set(record.uuid, at)
    for (const block of record.message?.content ?? []) {
      if (block.type === 'text' && block.text.trim()) {
        messages.push({ role: 'claude', id: record.uuid, at, text: block.text })
        const text = record.message.stop_reason === 'end_turn' && !askedInBox && closingQuestion(block.text)
        if (text) ask(record.uuid, at, { kind: 'closing', text })
      } else if (block.type === 'tool_use') {
        onToolUse(block, at)
      }
    }
  }

  // Claude writes the input, and a call the app turned down for its shape is in the transcript too.
  function onToolUse({ id, name, input }, at) {
    const picked = name === 'AskUserQuestion' ? objectsIn(input?.questions).filter((part) => isText(part.question)) : []
    if (picked.length) {
      const parts = picked.map((part) => ({ text: part.question, multiSelect: Boolean(part.multiSelect), options: objectsIn(part.options).filter(({ label }) => isText(label)).map(({ label, description }) => ({ label, description })) }))
      ask(id, at, { kind: 'picker', text: parts[0].text, options: parts[0].options, parts })
      messages.push({ role: 'question', id, at, text: parts.map((part) => part.text).join('\n\n') })
    } else if (name?.endsWith('__wrap_up') && isText(input?.ask)) {
      const labels = objectsIn(input.actions).map(({ label, action }) => label ?? (isText(action) ? named(action) : null))
      ask(id, at, { kind: 'box', text: input.ask, options: labels.filter(isText).map((label) => ({ label })) })
      messages.push({ role: 'question', id, at, text: input.ask })
    } else if (messages.at(-1)?.role === 'steps') {
      messages.at(-1).count += 1
    } else {
      messages.push({ role: 'steps', id, at, count: 1 })
    }
  }

  function onUser(record) {
    const content = record.message?.content
    const results = Array.isArray(content) ? content.filter((block) => block?.type === 'tool_result') : []
    for (const result of results) {
      const id = `${sessionId}:${result.tool_use_id}`
      const isPicker = events.some((event) => event.kind === 'picker' && event.id === id)
      if (isPicker && !result.is_error) startTurn({ type: 'picked', id, at: record.timestamp, answer: pickerAnswer(record, result) })
    }
    if (!results.length) onMessage(record, content, record.sentAtMs && new Date(record.sentAtMs).toISOString())
  }

  function onMessage({ uuid, timestamp: at, origin, isMeta, entrypoint }, content, sentAt) {
    const raw = plainText(content)
    // The app puts its own notes in front of what the user typed.
    const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
    if (text && isHuman({ origin, isMeta, entrypoint }, text)) {
      const isCommand = /^<(bash-input|command-)/.test(text)
      startTurn(isCommand ? { type: 'turn', by: 'you', at } : { type: 'reply', at, sentAt: sentAt ?? at, text })
      messages.push({ role: 'you', id: uuid, at, text: isCommand ? commandText(text) : text })
    } else if (!isMeta || origin) {
      startTurn({ type: 'turn', by: 'auto', at })
      messages.push({ role: 'auto', id: uuid, at, label: automatedLabel(origin, raw), text: raw.slice(0, 4000) })
    }
  }

  return {
    messages,
    events,
    timeOf: (uuid) => times.get(uuid),
    push(record) {
      if (record.isSidechain) return
      if (record.type === 'assistant') onAssistant(record)
      else if (record.type === 'user') onUser(record)
      else if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
        const { origin, prompt, isMeta, timestamp } = record.attachment
        onMessage({ ...record, origin, isMeta }, prompt, timestamp)
      }
    }
  }
}

// What a turn leaves the user to answer: its closing paragraph when that ends in a question, else
// every question in the last few paragraphs. Code, quotes and table rows are other people's words.
export function closingQuestion(text) {
  const paragraphs = text
    .replace(/^\s*```[\s\S]*?^\s*```\s*$/gm, '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
  const last = paragraphs.at(-1)?.replace(/^\s*>\s?/gm, '').trim() ?? ''
  if (ENDS_IN_QUESTION.test(last)) {
    const context = last.length < SHORT_QUESTION ? paragraphs.at(-2) : null
    return [context, unbold(last)].filter(Boolean).join('\n\n').slice(-600)
  }

  const asked = paragraphs
    .slice(-TAIL_PARAGRAPHS)
    .flatMap((paragraph) => paragraph.split('\n'))
    .filter((line) => !/^\s*[>|#]/.test(line))
    .flatMap((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, '').split(/(?<=[.!?][*_)]*)\s+/))
    .filter((sentence) => ENDS_IN_QUESTION.test(sentence) && !/["“][^"”]*\?["”]/.test(sentence))
    .map(unbold)
  if (asked.length < 2) return asked[0] ?? null
  return asked.map((sentence) => `- ${sentence}`).join('\n')
}

const unbold = (text) => text.replace(/^\*\*([\s\S]*)\*\*$/, '$1').trim()

const isText = (value) => typeof value === 'string' && value.trim() !== ''
const objectsIn = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [])

function plainText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block?.type === 'text' ? block.text : block?.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n')
}

function isHuman({ origin, isMeta, entrypoint }, text) {
  if (origin) return origin.kind === 'human'
  // Terminal sessions and replies sent by this hub carry no origin; the desktop app always sets it.
  return entrypoint !== 'claude-desktop' && !isMeta && (text.startsWith(REPLY_PREFIX) || !/^(<|\[Request interrupted|This session is being continued)/.test(text))
}

function commandText(text) {
  const tag = (name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim()
  const shell = tag('bash-input')
  if (shell) return `! ${shell}`
  return [tag('command-name') ?? tag('command-message') ?? 'Command', tag('command-args')].filter(Boolean).join(' ')
}

function automatedLabel(origin, text) {
  if (/<ci-monitor-event>|Auto-fix/.test(text.slice(0, 300))) return 'Auto-fix event'
  if (origin?.kind === 'peer') return 'Message from another session'
  if (origin?.kind === 'task-notification') return 'Background task finished'
  if (text.startsWith('This session is being continued')) return 'Conversation compacted'
  return 'Automatic message'
}

function pickerAnswer(record, result) {
  const answers = record.toolUseResult?.answers
  if (answers && typeof answers === 'object') return Object.values(answers).flat().join(' · ')
  return plainText(result.content)
}

// One of the app's own buttons, such as "create_pr", comes without a label.
function named(action) {
  return (action[0].toUpperCase() + action.slice(1)).replaceAll('_', ' ')
}

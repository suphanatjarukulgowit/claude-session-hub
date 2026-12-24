let token = document.querySelector('meta[name="hub-token"]').content
const sidebar = document.querySelector('#sidebar')
const main = document.querySelector('#main')
const toast = document.querySelector('#toast')

let state = { sessions: [], questions: [], signedIn: false }
let chat = null
let loaded = false
// What the user typed survives a reload of the page.
const drafts = new Map(stored('drafts'))
const replying = new Set(stored('replying'))
const settledJobs = new Set(stored('settledJobs'))
const collapsed = new Set(stored('collapsed'))
// The box whose message is being put in the Claude app, one at a time.
let typing = null
// The question each chat box answers, fixed once the user starts typing: '' for none.
const targets = new Map(stored('targets'))
const errors = new Map()
let search = ''
let showArchived = false

const STATE_LABELS = { working: 'Claude is working', waiting: 'Waiting in the app', open: 'Open in the app', closed: 'Closed', sending: 'Sending your reply' }
const SOLVED_LABELS = { reply: 'You replied', picker: 'You chose', hand: 'You marked it solved' }

function stored(name) {
  return JSON.parse(sessionStorage.getItem(name) ?? '[]')
}

function store() {
  for (const [name, value] of Object.entries({ drafts, replying, settledJobs, collapsed, targets })) sessionStorage.setItem(name, JSON.stringify([...value]))
}

// ---------- DOM helpers. Text always goes in as text, never as HTML.

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value)
    else if (name in node && !name.startsWith('aria') && typeof value !== 'object') node[name] = value
    else node.setAttribute(name, value)
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false))
  return node
}

function inline(text) {
  const nodes = []
  const pattern = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)<>\]]+)/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    nodes.push(text.slice(last, match.index))
    if (match[1]) nodes.push(h('code', {}, match[1]))
    else if (match[2]) nodes.push(h('strong', {}, inline(match[2])))
    else if (match[3]) nodes.push(anchor(match[3], match[4]))
    else nodes.push(anchor(match[5], match[5]))
    last = match.index + match[0].length
  }
  nodes.push(text.slice(last))
  return nodes
}

function anchor(label, href) {
  if (/^#local_/.test(href)) return h('a', { href: `#/s/${href.slice(1)}` }, label)
  if (/^https?:\/\//.test(href)) return h('a', { href, target: '_blank', rel: 'noreferrer' }, label)
  return h('code', { title: href }, label)
}

function markdown(text) {
  const blocks = []
  const lines = text.split('\n')
  const isRow = (line) => /^\s*\|.*\|\s*$/.test(line ?? '')
  const item = /^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      const code = []
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i])
      i++
      blocks.push(h('pre', {}, h('code', {}, code.join('\n'))))
    } else if (isRow(line) && /^[\s|:-]+$/.test(lines[i + 1] ?? '')) {
      const rows = []
      for (; isRow(lines[i]); i++) rows.push(lines[i].trim().slice(1, -1).split('|'))
      const cells = (row, tag) => h('tr', {}, row.map((cell) => h(tag, {}, inline(cell.trim()))))
      blocks.push(h('table', {}, cells(rows[0], 'th'), rows.slice(2).map((row) => cells(row, 'td'))))
    } else if (item.test(line)) {
      const list = h(item.exec(line)[1] ? 'ol' : 'ul')
      if (item.exec(line)[1]) list.start = Number(item.exec(line)[1])
      for (; i < lines.length && item.test(lines[i]); i++) list.append(h('li', {}, inline(item.exec(lines[i])[2])))
      blocks.push(list)
    } else if (/^#{1,6}\s/.test(line)) {
      blocks.push(h('h3', {}, inline(line.replace(/^#+\s*/, ''))))
      i++
    } else if (!line.trim()) {
      i++
    } else {
      const paragraph = [line]
      for (i++; i < lines.length && lines[i].trim() && !/^\s*(```|#{1,6}\s|\|)/.test(lines[i]) && !item.test(lines[i]); i++) paragraph.push(lines[i])
      blocks.push(h('p', {}, inline(paragraph.join('\n').replace(/^>\s?/gm, ''))))
    }
  }
  return blocks
}

function ago(iso) {
  if (!iso) return ''
  const minutes = Math.round((Date.now() - new Date(iso)) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

const exact = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`

function notify(text, action = null) {
  toast.replaceChildren(text, ...(action ? [h('button', { className: 'link', onclick: action.run }, action.label)] : []))
  toast.classList.add('show')
  clearTimeout(notify.timer)
  notify.timer = setTimeout(() => toast.classList.remove('show'), action ? 9000 : 4500)
}

// ---------- Data

async function request(url, payload, retry = true) {
  const response = await fetch(url, payload && { method: 'POST', headers: { 'x-hub-token': token, 'content-type': 'application/json' }, body: JSON.stringify(payload) })
  if (response.status === 403 && payload && retry) {
    // The hub was restarted and has a new token.
    token = /name="hub-token" content="(\w+)"/.exec(await (await fetch('/')).text())[1]
    return request(url, payload, false)
  }
  const value = await response.json()
  if (!response.ok) throw new Error(value.error)
  return value
}

function route() {
  const [, view, id, question] = location.hash.split('/').map(decodeURIComponent)
  if (view === 's' && id) return { view: 'session', id, question }
  return { view: view === 'solved' ? 'solved' : 'pending' }
}

async function refresh() {
  const { view, id } = route()
  try {
    state = await request('/api/state')
    if (view === 'session') chat = { id, ...(await request(`/api/sessions/${encodeURIComponent(id)}`)) }
    loaded = true
    state.sessions.forEach(settle)
  } catch (error) {
    if (view === 'session') chat = { id, messages: [], hidden: 0, error: error.message }
    else notify(`Could not load sessions: ${error.message}`)
  }
  render()
}

const chatKey = (session) => `chat:${session.id}`

// A draft goes only once its message is in the conversation. One that is not comes back.
function settle(session) {
  const { job } = session
  if (!job || job.state === 'running' || settledJobs.has(job.startedAt)) return
  const key = job.composer
  if (job.delivered) {
    if (drafts.get(key) === job.draft) drafts.delete(key)
    targets.delete(key)
    replying.delete(key)
    notify(job.state === 'done' ? `Claude finished in "${session.title}".` : `Claude stopped early in "${session.title}": ${job.error}`)
  } else {
    if (!drafts.get(key)) drafts.set(key, job.draft)
    if (key !== chatKey(session)) replying.add(key)
  }
  settledJobs.add(job.startedAt)
  store()
}

function jobProblem(session, key) {
  const { job } = session
  if (job?.state !== 'failed' || job.delivered || job.composer !== key || session.lastActivityAt > job.endedAt) return null
  return `Your message did not go through: ${job.error}`
}

const sessionOf = (id) => state.sessions.find((session) => session.id === id)
const isSending = (session) => session.job?.state === 'running'
const listed = (question) => showArchived || !sessionOf(question.sessionId)?.archived

// ---------- Actions

async function mark(questions, status) {
  try {
    await request('/api/questions/status', { ids: questions.map((question) => question.id), status })
    await refresh()
    if (status === 'pending') notify('Back in Pending.')
    else notify(questions.length > 1 ? `${questions.length} questions marked solved.` : 'Marked solved.', { label: 'Undo', run: () => mark(questions, 'pending') })
  } catch (error) {
    notify(error.message)
  }
}

async function send(session, question, key) {
  const text = drafts.get(key) ?? ''
  if (!text.trim() || typing) return
  if (!sendsHere(session)) typing = key
  errors.delete(key)
  render()
  try {
    const { delivered } = await request(`/api/sessions/${encodeURIComponent(session.id)}/send`, { text, questionId: question?.id, composer: key })
    if (delivered) {
      drafts.delete(key)
      replying.delete(key)
      targets.delete(key)
      store()
      notify(`Sent in "${session.title}".`)
    }
  } catch (error) {
    errors.set(key, error.message)
  }
  typing = null
  await refresh()
}

const sendsHere = (session) => session.state === 'closed' && state.signedIn
// Return would answer a prompt that is waiting in the app.
const sendsInApp = (session) => Boolean(session.link) && !sendsHere(session) && session.state !== 'waiting'

async function copyAndOpen(session, question, key) {
  const text = (drafts.get(key) ?? '').trim()
  try {
    if (text) await navigator.clipboard.writeText((question?.quote ?? '') + text)
    notify(!text ? 'Opening the session in Claude.' : question ? 'Question and answer copied. In the session that opens, press ⌘V, then Return.' : 'Message copied. In the session that opens, press ⌘V, then Return.')
    location.assign(session.link)
  } catch {
    errors.set(key, 'The browser blocked copying. Select the text and copy it yourself.')
    render()
  }
}

// ---------- Views

function sessionState(session) {
  const name = isSending(session) ? 'sending' : session.state
  return h('span', { className: `small state-${name}` }, STATE_LABELS[name])
}

// The chat box answers the newest open question unless the user picks another one, or none.
function chatTarget(session, pending) {
  const chosen = targets.get(chatKey(session))
  if (chosen === '') return null
  return state.questions.find((question) => question.id === chosen) ?? pending[0] ?? null
}

function targetPicker(session, pending, target) {
  const key = chatKey(session)
  const choices = target && !pending.includes(target) ? [target, ...pending] : pending
  if (!choices.length) return null
  const shorten = (text) => (text.length > 110 ? `${text.slice(0, 110)}…` : text).replace(/[*`\n]+/g, ' ')
  return h('label', { className: 'target small' }, 'Answering',
    h('select', { 'data-key': `target:${key}`, onchange: (event) => { targets.set(key, event.target.value); store(); render() } },
      choices.map((question) => h('option', { value: question.id, selected: question === target }, shorten(question.text))),
      h('option', { value: '', selected: !target }, 'No question, just a message')))
}

function composer(session, question, key, picker = null) {
  // Resuming a session the app holds open would split its conversation, so that one goes by copy.
  const canSend = sendsHere(session) || sendsInApp(session)
  if (isSending(session) && session.job.composer === key) return sendingView(session)
  const area = h('textarea', {
    'data-key': key,
    'aria-label': question ? 'Your reply' : 'Message',
    placeholder: question ? 'Your reply' : 'Message this session',
    value: drafts.get(key) ?? '',
    oninput: (event) => {
      drafts.set(key, event.target.value)
      if (picker && !targets.has(key)) targets.set(key, question?.id ?? '')
      if (picker && !event.target.value) targets.delete(key)
      store()
      if (sendButton) sendButton.disabled = !event.target.value.trim() || isSending(session) || Boolean(typing)
    },
    onkeydown: (event) => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || isSending(session)) return
      if (canSend) send(session, question, key)
      else if (session.link) copyAndOpen(session, question, key)
    }
  })
  const sendButton = canSend && h('button', { className: 'button primary', disabled: !(drafts.get(key) ?? '').trim() || isSending(session) || Boolean(typing), onclick: () => send(session, question, key) }, typing === key ? 'Sending in Claude…' : 'Send')
  const problem = errors.get(key) ?? jobProblem(session, key)
  const why = isSending(session)
    ? h('span', { className: 'small muted' }, 'Claude is still working on your other message.')
    : canSend
    ? sendsInApp(session) && h('span', { className: 'small muted' }, 'Open in the Claude app: the hub switches there, sends this and comes back.')
    : !session.link && session.state !== 'closed'
      ? h('span', { className: 'small muted' }, 'This session is open in a terminal, so reply there.')
    : session.state === 'closed'
      ? h('span', { className: 'small muted' }, 'To send from here, run ', h('code', {}, 'claude auth login'), ' in a terminal once.')
      : h('span', { className: 'small muted' }, 'This session is open in the Claude app, and Claude is showing a prompt there. Answer that first.')
  return h('div', { className: 'composer' },
    picker,
    area,
    problem && h('p', { className: 'error small', role: 'alert' }, problem),
    h('div', { className: 'row' },
      sendButton,
      session.link && !isSending(session) && h('button', { className: canSend ? 'button' : 'button primary', onclick: () => copyAndOpen(session, question, key) }, 'Copy and open in Claude'),
      why))
}

// The hub is writing this conversation now, so nothing here offers to open it elsewhere.
function sendingView(session) {
  return h('div', { className: 'composer' },
    h('p', { className: 'answer' }, session.job.draft),
    h('div', { className: 'row' },
      h('span', { className: 'state-sending' }, 'Claude is working on your message…'),
      h('button', { className: 'button', onclick: async () => { await request(`/api/sessions/${encodeURIComponent(session.id)}/stop`, {}).catch((error) => notify(error.message)); refresh() } }, 'Stop')))
}

function questionView(question, { jump = true } = {}) {
  const session = sessionOf(question.sessionId)
  const key = question.id
  const solved = question.status === 'solved'
  const inPicker = question.kind === 'picker' && session.state === 'waiting'
  const facts = [
    question.timesAsked > 1 ? `Asked ${question.timesAsked} times since ${exact(question.firstAskedAt)}` : `Asked ${ago(question.at)}`,
    !solved && question.autoTurnsSince > 0 && `${plural(question.autoTurnsSince, 'automatic turn')} since`,
    question.kind === 'action' && 'Something for you to do',
    question.reopened && 'You reopened it'
  ].filter(Boolean).join(' · ')
  const choose = (line) => {
    const lines = (drafts.get(key) ?? '').split('\n').filter(Boolean)
    if (line && !lines.includes(line)) drafts.set(key, [...lines, line].join('\n'))
    replying.add(key)
    store()
    render()
    document.querySelector(`textarea[data-key="${CSS.escape(key)}"]`)?.focus()
  }
  const parts = question.parts.length > 1 ? question.parts : [question]
  // One click answers a question on its own. It never sends over words already typed, or half of a
  // question that has several parts.
  const answer = (label) => {
    const typed = (drafts.get(key) ?? '').trim()
    if (parts.length > 1 || (typed && typed !== label) || isSending(session) || typing) return choose(label)
    drafts.set(key, label)
    replying.add(key)
    store()
    if (sendsHere(session) || sendsInApp(session)) send(session, question, key)
    render()
  }

  // Claude holds this question open in the app and takes the answer only there.
  const openPicker = (label = null) => {
    notify(label ? `Opening the question in Claude. Pick "${label}" there.` : 'Opening the question in Claude.')
    location.assign(session.link)
  }

  return h('article', { className: 'question' },
    parts.map((part) => [
      h('div', { className: 'ask' }, markdown(part.text)),
      !solved && part.options?.length > 0 && h('div', { className: 'row' }, part.options.map((option) =>
        h(inPicker && !session.link ? 'span' : 'button', { className: 'option', onclick: inPicker ? session.link && (() => openPicker(option.label)) : () => answer(parts.length > 1 ? `${part.text} ${option.label}` : option.label) }, option.label, option.description && h('small', {}, option.description))))
    ]),
    solved && question.answer && h('p', { className: 'answer' }, question.answer),
    h('p', { className: 'small muted', title: exact(question.at) }, solved ? `${SOLVED_LABELS[question.solvedBy] ?? 'Solved'} ${ago(question.solvedAt)} · ${facts}` : facts),
    (replying.has(key) || (isSending(session) && session.job.composer === key)) && !solved && composer(session, question, key),
    h('div', { className: 'row' },
      !solved && inPicker && session.link && h('button', { className: 'button primary', onclick: () => openPicker() }, 'Answer in Claude'),
      !solved && inPicker && h('span', { className: 'small muted' }, `Claude is showing this question ${session.link ? 'in the app' : 'in a terminal'} and takes the answer there.`),
      !solved && !inPicker && !replying.has(key) && h('button', { className: 'button', onclick: () => choose('') }, 'Reply'),
      h('button', { className: 'button', onclick: () => mark([question], solved ? 'pending' : 'solved') }, solved ? 'Move back to pending' : 'Mark solved'),
      jump && h('a', { className: 'small', onclick: () => setTimeout(showLinkedMessage), href: `#/s/${encodeURIComponent(session.id)}/${encodeURIComponent(question.latestId.slice(session.id.length + 1))}` }, 'See it in the chat')))
}

function markAllButton(questions) {
  return questions.length > 1 && h('button', { className: 'button small', onclick: () => mark(questions, 'solved') }, 'Mark all solved')
}

function partOf(parent) {
  return parent && h('p', { className: 'part-of small muted' }, 'Part of ', h('a', { href: `#/s/${encodeURIComponent(parent.id)}` }, parent.title))
}

function renderInbox(view) {
  const visible = state.questions.filter(listed)
  const shown = visible.filter((question) => question.status === view)
  const groups = Map.groupBy(shown, (question) => question.sessionId)
  const hiddenPending = state.questions.filter((question) => question.status === 'pending').length - visible.filter((question) => question.status === 'pending').length
  const tab = (name, label) => h('button', { 'aria-pressed': String(view === name), onclick: () => (location.hash = name === 'solved' ? '#/solved' : '#/') },
    `${label} (${visible.filter((question) => question.status === name).length})`)
  return h('div', { className: 'page' },
    h('h1', {}, 'Needs your input'),
    h('div', { className: 'tabs' }, tab('pending', 'Pending'), tab('solved', 'Solved')),
    !loaded && h('p', { className: 'empty' }, 'Reading your sessions…'),
    loaded && !shown.length && h('p', { className: 'empty' }, view === 'solved' ? 'Questions you answer or mark solved show up here.' : 'Nothing is waiting on you.'),
    loaded && view === 'pending' && hiddenPending > 0 && h('p', { className: 'small muted more' }, `${hiddenPending} more in archived sessions. `, h('button', { className: 'link', onclick: () => { showArchived = true; render() } }, 'Show them')),
    [...groups].map(([id, questions]) => {
      const session = sessionOf(id)
      return h('section', { className: 'group' },
        h('header', {},
          h('h2', {}, h('button', { className: 'link', onclick: () => (location.hash = `#/s/${encodeURIComponent(id)}`) }, session.title)),
          session.pullRequest && h('a', { className: 'small', href: session.pullRequest.url, target: '_blank', rel: 'noreferrer' }, `PR ${session.pullRequest.number}`),
          sessionState(session),
          view === 'pending' && markAllButton(questions),
          partOf(sessionOf(session.parentId))),
        questions.map((question) => questionView(question)))
    }))
}

function messageView(message, questions) {
  if (message.role === 'steps') return h('p', { className: 'aside' }, `Claude ran ${plural(message.count, 'step')}`)
  if (message.role === 'auto') return h('details', { className: 'aside', 'data-message': message.id }, h('summary', {}, `${message.label} · ${ago(message.at)}`), h('pre', {}, message.text))
  const question = questions.find((other) => other.askIds.some((id) => id.endsWith(`:${message.id}`)))
  if (message.role === 'question') {
    const label = question?.status === 'pending' ? 'Pending' : 'Solved'
    return h('div', { className: `message asked ${question?.status === 'pending' ? '' : 'solved'}`, 'data-message': message.id }, markdown(message.text), h('p', { className: 'small muted' }, label))
  }
  return h('div', { className: `message ${message.role}`, 'data-message': message.id, title: exact(message.at) }, message.role === 'you' ? message.text : markdown(message.text))
}

function renderSession(id) {
  const session = sessionOf(id)
  if (!session) return h('p', { className: 'empty' }, loaded ? 'This session is no longer on this computer.' : 'Reading your sessions…')
  const questions = state.questions.filter((question) => question.sessionId === id)
  const pending = questions.filter((question) => question.status === 'pending')
  const target = chatTarget(session, pending)
  const parent = sessionOf(session.parentId)
  const current = chat?.id === id ? chat : null
  return h('div', { className: 'chat' },
    h('header', {},
      h('h1', {}, session.title),
      partOf(parent),
      h('div', { className: 'row small muted' },
        session.project, sessionState(session),
        session.pullRequest && h('a', { href: session.pullRequest.url, target: '_blank', rel: 'noreferrer' }, `PR ${session.pullRequest.number}`),
        session.link && !isSending(session) && h('a', { href: session.link }, 'Open in Claude'))),
    h('div', { className: 'log', 'data-log': id },
      !current && h('p', { className: 'empty' }, 'Reading the chat…'),
      current?.error && h('p', { className: 'error' }, current.error),
      current?.hidden > 0 && h('p', { className: 'aside' }, `${plural(current.hidden, 'earlier entry').replace('entrys', 'entries')} not shown. Open the session in Claude to read them.`),
      current?.messages.map((message) => messageView(message, questions))),
    h('div', { className: 'dock' },
      pending.length > 0 && h('div', { className: 'waiting' },
        h('details', { 'data-dock': id }, h('summary', { className: 'state-waiting' }, `${plural(pending.length, 'question')} waiting for you`), pending.map((question) => questionView(question))),
        markAllButton(pending)),
      composer(session, target, chatKey(session), targetPicker(session, pending, target))))
}

// Main sessions with their sub sessions, the family with the latest activity first. A search keeps
// the main sessions of what it finds, so that a match is still shown in its place.
function familiesOf(matches, searching) {
  const shown = new Set(matches)
  if (searching) for (const session of matches) for (let parent = sessionOf(session.parentId); parent && !shown.has(parent); parent = sessionOf(parent.parentId)) shown.add(parent)
  const nodes = new Map([...shown].map((session) => [session.id, { session, children: [], latest: session.lastActivityAt ?? '', pending: session.pending }]))
  const isRoot = ({ session }) => !nodes.has(session.parentId)
  const settleTree = (node) => {
    for (const child of node.children) {
      settleTree(child)
      node.pending += child.pending
      if (child.latest > node.latest) node.latest = child.latest
    }
    return node
  }
  for (const node of nodes.values()) if (!isRoot(node)) nodes.get(node.session.parentId).children.push(node)
  const byLatest = (a, b) => b.latest.localeCompare(a.latest)
  const roots = [...nodes.values()].filter(isRoot).map(settleTree)
  for (const node of nodes.values()) node.children.sort(byLatest)
  return roots.sort(byLatest)
}

function familyView({ session, children, pending }, currentId, searching) {
  const folded = children.length > 0 && collapsed.has(session.id) && !searching
  // A folded main session counts for the sub sessions it hides.
  const count = folded ? pending : session.pending
  const fold = () => {
    if (!collapsed.delete(session.id)) collapsed.add(session.id)
    store()
    render()
  }
  return h('li', {},
    h('div', { className: 'session-row' },
      children.length > 0 && h('button', { className: 'fold', 'aria-expanded': String(!folded), 'aria-label': `${plural(children.length, 'sub session')} of ${session.title}`, 'data-key': `fold:${session.id}`, disabled: searching, onclick: fold }, folded ? '▸' : '▾'),
      h('button', { className: 'session', title: session.title, 'aria-current': session.id === currentId ? 'page' : null, onclick: () => (location.hash = `#/s/${encodeURIComponent(session.id)}`) },
        h('span', { className: 'name' }, session.title),
        count ? h('span', { className: 'count', 'aria-label': `${count} pending` }, String(count)) : h('span'),
        h('span', { className: 'when small muted' }, ago(session.lastActivityAt), session.archived && ' · Archived', (session.state !== 'closed' || isSending(session)) && [' · ', sessionState(session)], folded && ` · ${plural(children.length, 'sub session')}`))),
    children.length > 0 && !folded && h('ul', {}, children.map((child) => familyView(child, currentId, searching))))
}

function renderSidebar() {
  const { view, id } = route()
  const pending = state.questions.filter((question) => listed(question) && question.status === 'pending').length
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  const matches = state.sessions.filter((session) =>
    (showArchived || !session.archived) && words.every((word) => `${session.title} ${session.project} ${session.branch ?? ''} ${session.pullRequest?.number ?? ''}`.toLowerCase().includes(word)))
  const families = familiesOf(matches, words.length > 0)
  return [
    h('div', { className: 'side-top' },
      h('button', { className: 'inbox-link', 'aria-current': view === 'session' ? null : 'page', onclick: () => (location.hash = '#/') }, 'Needs your input', h('span', { className: 'count' }, String(pending))),
      h('input', { className: 'search', type: 'search', placeholder: 'Find a session', 'aria-label': 'Find a session', 'data-key': 'search', value: search, oninput: (event) => { search = event.target.value; render() } }),
      h('label', { className: 'check small' }, h('input', { type: 'checkbox', checked: showArchived, onchange: (event) => { showArchived = event.target.checked; render() } }), 'Show archived')),
    h('nav', { className: 'session-list', 'data-log': 'sidebar' },
      loaded && !families.length && h('p', { className: 'empty' }, 'No session matches.'),
      [...Map.groupBy(families, ({ session }) => session.project)].map(([project, trees]) => [
        h('h2', {}, project),
        h('ul', {}, trees.map((tree) => familyView(tree, id, words.length > 0)))
      ]))
  ]
}

// A refresh rebuilds the page, so carry over what the user is in the middle of.
function render() {
  const { view, id } = route()
  const active = document.activeElement
  const focus = active?.dataset?.key && { key: active.dataset.key, start: active.selectionStart, end: active.selectionEnd }
  const scrolls = new Map([...document.querySelectorAll('[data-log]')].map((node) => [node.dataset.log, { top: node.scrollTop, end: node.scrollHeight - node.scrollTop - node.clientHeight < 40 }]))
  const heights = new Map([...document.querySelectorAll('textarea[data-key]')].map((node) => [node.dataset.key, node.style.height]))
  const unfolded = new Set([...document.querySelectorAll('details[open]')].map((node) => node.dataset.message ?? node.dataset.dock))
  const mainTop = main.scrollTop

  sidebar.replaceChildren(...renderSidebar().filter(Boolean))
  main.replaceChildren(view === 'session' ? renderSession(id) : renderInbox(view))

  for (const node of document.querySelectorAll('details')) node.open = unfolded.has(node.dataset.message ?? node.dataset.dock)
  for (const node of document.querySelectorAll('textarea[data-key]')) node.style.height = heights.get(node.dataset.key) ?? ''
  main.scrollTop = mainTop
  for (const node of document.querySelectorAll('[data-log]')) {
    const before = scrolls.get(node.dataset.log)
    node.scrollTop = node.dataset.log === 'sidebar' ? (before?.top ?? 0) : !before || before.end ? node.scrollHeight : before.top
  }
  if (focus) {
    const node = document.querySelector(`[data-key="${CSS.escape(focus.key)}"]`)
    node?.focus({ preventScroll: true })
    if (focus.start !== undefined) node?.setSelectionRange(focus.start, focus.end)
  }
}

function showLinkedMessage() {
  const { question } = route()
  if (!question) return
  const node = document.querySelector(`[data-message="${CSS.escape(question)}"]`)
  if (!node) return notify('That question is further back than the hub shows. Open the session in Claude to read it.')
  node.classList.add('found')
  node.scrollIntoView({ block: 'center' })
}

window.addEventListener('hashchange', async () => {
  main.scrollTop = 0
  render()
  await refresh()
  showLinkedMessage()
})
render()
refresh().then(showLinkedMessage)
const updates = new EventSource('/api/events')
updates.addEventListener('message', refresh)
// Also after the hub was restarted, when what the page shows may be over.
updates.addEventListener('open', refresh)

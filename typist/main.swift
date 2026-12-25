// Puts one message into the message box of one Claude session and presses Return, or picks the answers
// to a question Claude holds open there.
//
// The Claude app has no way for another program to do this, so it is done with keys. They are sent to
// the Claude process only, never to whatever is in front, and only when the app itself says that the
// right session is on screen, its message box was empty, and no prompt is waiting there: Return would
// answer that prompt.
//
// Keys reach the app only in front. With `background` set, the helper leaves whatever is in front
// there: it presses the session's row in the sidebar, sets the text and presses Send. When that cannot
// be done it reports `front`, with nothing sent.
//
// The message box is told from other text boxes, such as the app's terminal, by a label the hub passes
// in `box`. Without one the helper types nothing and lists the labels of the text boxes it sees.
//
// Answers are picked by pressing the option buttons themselves, no keys. A card counts only when it
// shows the very question and options the hub passed, so a permission prompt is never pressed.
//
// Usage: main <job.json> <result.json>
import AppKit
import ApplicationServices

struct Job: Decodable {
  let link, sessionId, cliSessionId, desktopDir, liveDir: String
  let text, box: String?
  let background: Bool?
  let questions: [Question]?
}

struct Question: Decodable {
  struct Option: Decodable {
    let label: String
    let description: String?
  }
  let text: String
  let multiSelect: Bool
  let options: [Option]
  let chosen: [String]
}

struct Failure: Error {
  let code, message: String
}

let CLAUDE = "com.anthropic.claudefordesktop"
let (KEY_V, KEY_RETURN): (CGKeyCode, CGKeyCode) = (9, 36)

func jsonFiles(_ folder: String) -> [[String: Any]] {
  let files = FileManager.default.enumerator(at: URL(fileURLWithPath: folder), includingPropertiesForKeys: nil)
  return (files?.allObjects as? [URL] ?? []).filter { $0.pathExtension == "json" }.compactMap {
    guard let data = try? Data(contentsOf: $0) else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  }
}

// Spins the run loop, which is what keeps the state of other apps current.
func wait(_ seconds: Double, until done: () -> Bool = { false }) -> Bool {
  let deadline = Date().addingTimeInterval(seconds)
  repeat {
    if done() { return true }
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
  } while Date() < deadline
  return done()
}

func behindFailed(_ why: String) -> Failure { Failure(code: "front", message: why) }

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

// The box may turn quotes, dashes and code marks into others, so only letters and digits count.
func letters(_ text: String) -> String {
  String(String.UnicodeScalarView(text.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }))
}

func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
  attribute(element, name) as? [AXUIElement] ?? []
}

// Everything of some kind in a window, top to bottom. Web pages can be asked directly, which spares
// walking a long chat.
func search(_ window: AXUIElement, key: String, limit: Int, roles: Set<String>) -> [AXUIElement] {
  let isWanted = { (element: AXUIElement) in roles.contains(attribute(element, kAXRoleAttribute) as? String ?? "") }
  let deadline = Date().addingTimeInterval(4)
  var (queue, found): ([AXUIElement], [AXUIElement]) = ([window], [])
  while !queue.isEmpty, Date() < deadline {
    let element = queue.removeFirst()
    if isWanted(element) { found.append(element) }
    if attribute(element, kAXRoleAttribute) as? String == "AXWebArea" {
      let query = ["AXSearchKey": key, "AXDirection": "AXDirectionNext", "AXResultsLimit": limit] as CFDictionary
      var value: CFTypeRef?
      if AXUIElementCopyParameterizedAttributeValue(element, "AXUIElementsForSearchPredicate" as CFString, query, &value) == .success,
         let matches = value as? [AXUIElement], !matches.isEmpty {
        found += matches.filter(isWanted)
        continue
      }
    }
    queue += elements(element, kAXChildrenAttribute)
  }
  return found.reduce(into: []) { all, element in if !all.contains(element) { all.append(element) } }
}

func textBoxes(in window: AXUIElement) -> [AXUIElement] {
  search(window, key: "AXTextFieldSearchKey", limit: 50, roles: [kAXTextAreaRole])
}

// What the app calls a text box, never what is written in it.
func labels(_ box: AXUIElement) -> [String] {
  let names = [kAXDescriptionAttribute, kAXTitleAttribute, kAXPlaceholderValueAttribute, "AXDOMIdentifier"].compactMap { attribute(box, $0) as? String }
  return (names + (attribute(box, "AXDOMClassList") as? [String] ?? [])).filter { !$0.isEmpty }
}

// One session of the Claude app, on screen.
final class Screen {
  let job: Job
  let claude: NSRunningApplication
  let app: AXUIElement
  private var openedAt = Date()

  // Keys reach the message box only in the app in front. Buttons can be pressed behind another app.
  init(_ job: Job, inFront: Bool) throws {
    if job.background == true {
      guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: CLAUDE).first else { throw behindFailed("the Claude app is not open") }
      (self.job, claude) = (job, running)
      app = AXUIElementCreateApplication(running.processIdentifier)
      AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      try openBehind()
      return
    }
    guard let link = URL(string: job.link), link.scheme == "claude" else { throw Failure(code: "link", message: "This session has no link.") }
    let started = Date()
    NSWorkspace.shared.open(link)
    var running: NSRunningApplication?
    guard wait(8, until: {
      running = NSRunningApplication.runningApplications(withBundleIdentifier: CLAUDE).first
      return running != nil
    }), let running else { throw Failure(code: "session", message: "The Claude app did not open.") }
    (self.job, claude) = (job, running)
    openedAt = started
    app = AXUIElementCreateApplication(running.processIdentifier)
    // Without this the app describes nothing inside its window.
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard wait(8, until: { isShown() && (!inFront || isInFront()) }) else {
      throw Failure(code: "session", message: isShown() ? "Another app came to the front while the hub was sending, so nothing was sent. Send it again and wait a moment." : "The Claude app did not show that session.")
    }
  }

  // The session's link always brings the app to the front, but its row in the sidebar does not. It is
  // pressed even when the session seems to be on screen: the app does not write down when you leave a
  // session for something that is not one on this Mac.
  private func openBehind() throws {
    let sessions = jsonFiles(job.desktopDir)
    let title = letters(sessions.first { $0["sessionId"] as? String == job.sessionId }?["title"] as? String ?? "")
    guard !title.isEmpty else { throw behindFailed("the session has no title") }
    let named = sessions.filter { letters($0["title"] as? String ?? "") == title && $0["isArchived"] as? Bool != true }
    guard named.count <= 1 else { throw behindFailed("several sessions have the same title") }
    // You are using the app, and would have the session you are in taken away.
    guard !isInFront() else { throw behindFailed("the Claude app is in front") }
    var rows: [AXUIElement] = []
    _ = wait(2) {
      guard let window else { return false }
      let all = search(window, key: "AXControlSearchKey", limit: 5000, roles: BUTTONS) + search(window, key: "AXLinkSearchKey", limit: 5000, roles: ["AXLink"])
      rows = all.filter { spoken($0).contains { $0.contains(title) } }
      return !rows.isEmpty
    }
    let exact = rows.filter { spoken($0).contains(title) }
    guard exact.count == 1 else { throw behindFailed("\(exact.count) rows in the sidebar have exactly its title, and these contain it: \(rows.prefix(5).map(spoken))") }
    guard !isInFront() else { throw behindFailed("the Claude app is in front") }
    openedAt = Date()
    guard AXUIElementPerformAction(exact[0], kAXPressAction as CFString) == .success else { throw behindFailed("its row in the sidebar could not be pressed") }
    guard wait(8, until: { isShown() }) else { throw behindFailed("its row in the sidebar did not open it") }
  }

  var window: AXUIElement? {
    (attribute(app, kAXFocusedWindowAttribute) ?? attribute(app, kAXMainWindowAttribute) ?? elements(app, kAXWindowsAttribute).first).map { $0 as! AXUIElement }
  }

  func isInFront() -> Bool { attribute(app, kAXFrontmostAttribute) as? Bool == true }

  // The app writes down when each session was last on screen.
  func isShown() -> Bool {
    let focusedAt = { (session: [String: Any]) in (session["lastFocusedAt"] as? Double ?? 0) / 1000 }
    let latest = jsonFiles(job.desktopDir).max { focusedAt($0) < focusedAt($1) }
    guard let latest, latest["sessionId"] as? String == job.sessionId else { return false }
    // Already the last one on screen, it may not be noted again; then give the link time to open it.
    return focusedAt(latest) >= openedAt.timeIntervalSince1970 || Date().timeIntervalSince(openedAt) > 2.5
  }
}

func isPromptOpen(_ job: Job) -> Bool {
  jsonFiles(job.liveDir).contains { $0["sessionId"] as? String == job.cliSessionId && $0["status"] as? String == "waiting" }
}

let promptOpen = Failure(code: "prompt", message: "Claude is showing a prompt in that session. Answer it there first.")
let draftThere = Failure(code: "draft", message: "There is already text in that session's message box.")

func content(_ box: AXUIElement) -> String {
  let value = attribute(box, kAXValueAttribute) as? String ?? ""
  let placeholder = attribute(box, kAXPlaceholderValueAttribute) as? String ?? ""
  return letters(value) == letters(placeholder) ? "" : letters(value)
}

let SEND_NAMES: Set<String> = ["send", "sendmessage", "sendprompt", "submit"]

// In the smallest part of the window around the message box that has one.
func sendButton(near box: AXUIElement) -> AXUIElement? {
  var parent: AXUIElement? = box
  for _ in 0..<8 {
    parent = parent.flatMap { attribute($0, kAXParentAttribute) }.map { $0 as! AXUIElement }
    guard let parent else { return nil }
    let buttons = subtree(parent).filter { attribute($0, kAXRoleAttribute) as? String == kAXButtonRole }
    if let found = buttons.first(where: { spoken($0).contains { SEND_NAMES.contains($0.lowercased()) } }) {
      return attribute(found, kAXEnabledAttribute) as? Bool != false ? found : nil
    }
  }
  return nil
}

func sendBehind(_ text: String, _ job: Job) throws {
  if isPromptOpen(job) { throw promptOpen }
  let screen = try Screen(job, inFront: false)
  var found: AXUIElement?
  _ = wait(3) {
    let boxes = (screen.window.map(textBoxes) ?? []).filter { labels($0).contains(job.box ?? "") }
    // Two sessions side by side have one each.
    found = boxes.count == 1 ? boxes[0] : nil
    return found != nil
  }
  guard let box = found else { throw behindFailed("there is not exactly one message box") }
  guard content(box).isEmpty else { throw draftThere }
  AXUIElementSetAttributeValue(box, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  _ = wait(1) { attribute(box, kAXFocusedAttribute) as? Bool == true }

  func empty() throws {
    if content(box).isEmpty { return }
    AXUIElementSetAttributeValue(box, kAXValueAttribute as CFString, "" as CFString)
    guard wait(2, until: { content(box).isEmpty }) else {
      throw Failure(code: "paste", message: "Your message is in the session's message box, but it was not sent. Check it there.")
    }
  }
  // Setting the text could run its lines together, which `letters` does not notice.
  func lines(_ text: String) -> [String] { text.components(separatedBy: .newlines).map(letters).filter { !$0.isEmpty } }
  func isIn() -> Bool { lines(attribute(box, kAXValueAttribute) as? String ?? "") == lines(text) }

  if isPromptOpen(job) { throw promptOpen }
  guard screen.isShown(), !screen.isInFront() else { throw behindFailed("you went on to something else in the Claude app") }
  AXUIElementSetAttributeValue(box, kAXValueAttribute as CFString, text as CFString)
  var button: AXUIElement?
  let isReady = wait(3) {
    button = isIn() ? sendButton(near: box) : nil
    return button != nil
  }
  // The app may undo what it did not do itself.
  _ = wait(0.4)
  guard isReady, let button, isIn() else {
    let why = isIn() ? "there is no Send button to press" : "the message box did not take the text as it is"
    try empty()
    throw behindFailed(why)
  }
  if isPromptOpen(job) || !screen.isShown() {
    try empty()
    throw isPromptOpen(job) ? promptOpen : behindFailed("another session came on screen")
  }
  AXUIElementPerformAction(button, kAXPressAction as CFString)
  guard wait(4, until: { content(box).isEmpty }) else {
    throw Failure(code: "return", message: "Your message is in the session's message box, but the Send button did not send it.")
  }
}

func send(_ text: String, _ job: Job) throws {
  if isPromptOpen(job) { throw promptOpen }
  let screen = try Screen(job, inFront: true)

  func messageBox() -> AXUIElement? {
    guard let focused = attribute(screen.app, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
    let element = focused as! AXUIElement
    guard let mark = job.box, attribute(element, kAXRoleAttribute) as? String == kAXTextAreaRole else { return nil }
    return labels(element).contains(mark) ? element : nil
  }
  func allBoxes() -> [AXUIElement] { screen.window.map(textBoxes) ?? [] }

  guard let mark = job.box else {
    _ = wait(1.5)
    let seen = allBoxes().map { labels($0) + ((attribute($0, kAXFocusedAttribute) as? Bool ?? false) ? ["(focused)"] : []) }
    throw Failure(code: "describe", message: "Text boxes: \(seen)")
  }
  // A session that was already on screen keeps the focus where the user last clicked.
  if !wait(1, until: { messageBox() != nil }) {
    let boxes = allBoxes().filter { labels($0).contains(mark) }
    // Two sessions side by side have one each, and only the focused one is known to be the right one.
    if boxes.count == 1 { AXUIElementSetAttributeValue(boxes[0], kAXFocusedAttribute as CFString, kCFBooleanTrue) }
  }
  guard wait(2, until: { messageBox() != nil }), screen.isInFront(), screen.isShown(), let box = messageBox() else {
    throw Failure(code: "box", message: "The session's message box is not ready for typing.")
  }
  guard content(box).isEmpty else { throw draftThere }

  let source = CGEventSource(stateID: .privateState)
  func press(_ key: CGKeyCode, _ flags: CGEventFlags = []) {
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down)
      event?.flags = flags
      event?.postToPid(screen.claude.processIdentifier)
    }
  }

  let clipboard = NSPasteboard.general
  let previous = clipboard.string(forType: .string)
  clipboard.clearContents()
  clipboard.setString(text, forType: .string)
  press(KEY_V, .maskCommand)
  // From here on a failure leaves the text on the clipboard, to paste by hand.
  guard wait(3, until: { content(box) == letters(text) }) else {
    throw Failure(code: "paste", message: "The message box does not hold exactly your message, so it was not sent. Check it there.")
  }
  if isPromptOpen(job) { throw promptOpen }
  guard screen.isInFront(), screen.isShown(), messageBox() == box else {
    throw Failure(code: "session", message: "The Claude app moved to something else, so your message was not sent.")
  }
  press(KEY_RETURN)
  guard wait(4, until: { content(box).isEmpty }) else {
    throw Failure(code: "return", message: "Your message is in the session's message box, but Return did not send it.")
  }
  clipboard.clearContents()
  if let previous { clipboard.setString(previous, forType: .string) }
}

let BUTTONS: Set<String> = [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole]
let (NEXT, BACK) = (["Next", "Send all", "Send", "Submit"], ["Previous question", "Show previous question"])

// The card in which Claude asks. It shows one question at a time.
struct Card {
  let root: AXUIElement
  let page: Int
  let buttons: [AXUIElement]

  func button(_ names: [String]) -> AXUIElement? {
    buttons.first { button in
      attribute(button, kAXEnabledAttribute) as? Bool != false && names.contains { spoken(button).contains(letters($0)) }
    }
  }
}

func subtree(_ root: AXUIElement, limit: Int = 800) -> [AXUIElement] {
  var (all, next) = ([root], 0)
  while next < all.count, all.count < limit {
    all += elements(all[next], kAXChildrenAttribute)
    next += 1
  }
  return all
}

// Read in the order it is shown, which the walk above does not keep.
func written(_ element: AXUIElement, depth: Int = 0) -> String {
  if attribute(element, kAXRoleAttribute) as? String == kAXStaticTextRole { return letters(attribute(element, kAXValueAttribute) as? String ?? "") }
  return depth > 30 ? "" : elements(element, kAXChildrenAttribute).map { written($0, depth: depth + 1) }.joined()
}

// A button may be named by the app or only by the text in it.
func spoken(_ button: AXUIElement) -> [String] {
  let names = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(button, $0) as? String }.map(letters)
  return (names + [written(button)]).filter { !$0.isEmpty }
}

// The card leaves out what a link points to and shows "(Recommended)" as a badge.
func shown(_ text: String) -> String {
  letters(text.replacingOccurrences(of: "\\]\\([^)]*\\)", with: "", options: .regularExpression))
}

func isButton(_ button: AXUIElement, for option: Question.Option) -> Bool {
  let label = shown(option.label.replacingOccurrences(of: "(Recommended)", with: ""))
  let description = String(shown(option.description ?? "").prefix(12))
  return spoken(button).contains { name in
    // The first letter may be the A, B or C in front of the option.
    [name, String(name.dropFirst())].contains { name in
      guard name.hasPrefix(label) else { return false }
      let rest = name.dropFirst(label.count)
      let after = rest.hasPrefix("Recommended") ? rest.dropFirst("Recommended".count) : rest
      return after.isEmpty || !description.isEmpty && after.hasPrefix(description)
    }
  }
}

func answer(_ questions: [Question], _ job: Job) throws {
  guard isPromptOpen(job) else { throw Failure(code: "gone", message: "Claude is no longer waiting for this answer.") }
  let screen = try Screen(job, inFront: false)
  var root: AXUIElement?

  func cardAt(_ root: AXUIElement) -> Card? {
    let text = written(root)
    guard let page = questions.firstIndex(where: { text.contains(shown($0.text)) }) else { return nil }
    let buttons = subtree(root).filter { BUTTONS.contains(attribute($0, kAXRoleAttribute) as? String ?? "") }
    let hasAll = questions[page].options.allSatisfy { option in buttons.contains { isButton($0, for: option) } }
    return hasAll ? Card(root: root, page: page, buttons: buttons) : nil
  }
  func card() -> Card? {
    if let root, let card = cardAt(root) { return card }
    root = nil
    guard let window = screen.window else { return nil }
    // It is below the chat, so the last buttons come first.
    for button in search(window, key: "AXControlSearchKey", limit: 5000, roles: BUTTONS).reversed() {
      guard questions.contains(where: { $0.options.contains { isButton(button, for: $0) } }) else { continue }
      var parent: AXUIElement? = button
      for _ in 0..<14 {
        parent = parent.flatMap { attribute($0, kAXParentAttribute) }.map { $0 as! AXUIElement }
        guard let parent else { break }
        if let card = cardAt(parent) {
          root = parent
          return card
        }
      }
    }
    return nil
  }
  func press(_ button: AXUIElement) { AXUIElementPerformAction(button, kAXPressAction as CFString) }
  func isOn(_ button: AXUIElement) -> Bool { (attribute(button, kAXValueAttribute) as? NSNumber)?.boolValue ?? false }
  let stuck = Failure(code: "stuck", message: "The Claude app did not take the answers, so check the question there. Some may already be picked.")

  guard wait(6, until: { card() != nil }) else {
    if job.background == true { throw behindFailed("the question was not found") }
    throw Failure(code: "card", message: "The hub could not find this question in the Claude app, so nothing was picked.")
  }
  // You may have looked at a later question there already.
  while let current = card(), current.page > 0, let back = current.button(BACK) {
    press(back)
    guard wait(3, until: { card().map { $0.page < current.page } ?? false }) else { throw stuck }
  }

  for (page, question) in questions.enumerated() {
    guard wait(4, until: { card()?.page == page }), let current = card() else { throw stuck }
    let isLast = page == questions.count - 1
    let isDone = { isLast ? !isPromptOpen(job) : card().map { $0.page != page } ?? false }
    let choices = try question.options.map { option in
      let matches = current.buttons.filter { isButton($0, for: option) }
      guard matches.count == 1 else { throw Failure(code: "card", message: "The hub could not tell the options of this question apart, so answer it in the Claude app.") }
      return (button: matches[0], isChosen: question.chosen.contains(option.label))
    }
    if question.multiSelect {
      for choice in choices where isOn(choice.button) != choice.isChosen {
        press(choice.button)
        guard wait(2, until: { isOn(choice.button) == choice.isChosen }) else { throw stuck }
      }
    } else if let choice = choices.first(where: \.isChosen) {
      press(choice.button)
      // One click is often enough; the last of several questions waits for Send.
      if wait(1.5, until: isDone) { continue }
    }
    // Behind another app the card is slow to say that Next or Send can be pressed.
    var next: AXUIElement?
    guard wait(4, until: {
      if isDone() { return true }
      next = card().flatMap { $0.page == page ? $0.button(NEXT) : nil }
      return next != nil
    }) else { throw stuck }
    if let next { press(next) }
    guard wait(isLast ? 8 : 4, until: isDone) else { throw stuck }
  }
}

let paths = CommandLine.arguments
guard paths.count == 3 else { exit(2) }
var result: [String: Any]
let before = NSWorkspace.shared.frontmostApplication
do {
  let job = try JSONDecoder().decode(Job.self, from: Data(contentsOf: URL(fileURLWithPath: paths[1])))
  let ask = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  guard AXIsProcessTrustedWithOptions(ask) else { throw Failure(code: "permission", message: "not allowed yet") }
  let isBehind = job.background == true
  if let questions = job.questions { try answer(questions, job) } else if isBehind { try sendBehind(job.text ?? "", job) } else { try send(job.text ?? "", job) }
  result = ["ok": true]
  // Not when you have already gone on to something else.
  if !isBehind, NSWorkspace.shared.frontmostApplication?.bundleIdentifier == CLAUDE { before?.activate() }
} catch let failure as Failure {
  result = ["ok": false, "code": failure.code, "error": failure.message]
} catch {
  result = ["ok": false, "code": "job", "error": "\(error)"]
}
try JSONSerialization.data(withJSONObject: result).write(to: URL(fileURLWithPath: paths[2]))

// Puts one message into the message box of one Claude session and presses Return.
//
// The Claude app has no way for another program to do this, so it is done with keys. They are sent to
// the Claude process only, never to whatever is in front, and only when the app itself says that the
// right session is on screen, its message box was empty, and no prompt is waiting there: Return would
// answer that prompt.
//
// The message box is told from other text boxes, such as the app's terminal, by a label the hub passes
// in `box`. Without one the helper types nothing and lists the labels of the text boxes it sees.
//
// Usage: main <job.json> <result.json>
import AppKit
import ApplicationServices

struct Job: Decodable {
  let text, link, sessionId, cliSessionId, desktopDir, liveDir: String
  let box: String?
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

// Every text box in a window. Web pages can be asked directly, which spares walking a long chat.
func textBoxes(in window: AXUIElement) -> [AXUIElement] {
  let deadline = Date().addingTimeInterval(4)
  var (queue, found): ([AXUIElement], [AXUIElement]) = ([window], [])
  while !queue.isEmpty, Date() < deadline {
    let element = queue.removeFirst()
    let role = attribute(element, kAXRoleAttribute) as? String
    if role == kAXTextAreaRole { found.append(element) }
    if role == "AXWebArea" {
      let query = ["AXSearchKey": "AXTextFieldSearchKey", "AXDirection": "AXDirectionNext", "AXResultsLimit": 50] as CFDictionary
      var value: CFTypeRef?
      if AXUIElementCopyParameterizedAttributeValue(element, "AXUIElementsForSearchPredicate" as CFString, query, &value) == .success,
         let boxes = value as? [AXUIElement], !boxes.isEmpty {
        found += boxes.filter { attribute($0, kAXRoleAttribute) as? String == kAXTextAreaRole }
        continue
      }
    }
    queue += elements(element, kAXChildrenAttribute)
  }
  return found.reduce(into: []) { all, box in if !all.contains(box) { all.append(box) } }
}

// What the app calls a text box, never what is written in it.
func labels(_ box: AXUIElement) -> [String] {
  let names = [kAXDescriptionAttribute, kAXTitleAttribute, kAXPlaceholderValueAttribute, "AXDOMIdentifier"].compactMap { attribute(box, $0) as? String }
  return (names + (attribute(box, "AXDOMClassList") as? [String] ?? [])).filter { !$0.isEmpty }
}

func send(_ job: Job) throws {
  let prompt = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  guard AXIsProcessTrustedWithOptions(prompt) else { throw Failure(code: "permission", message: "not allowed yet") }

  let isPromptOpen = { jsonFiles(job.liveDir).contains { $0["sessionId"] as? String == job.cliSessionId && $0["status"] as? String == "waiting" } }
  let promptOpen = Failure(code: "prompt", message: "Claude is showing a prompt in that session. Answer it there first.")
  if isPromptOpen() { throw promptOpen }

  guard let link = URL(string: job.link), link.scheme == "claude" else { throw Failure(code: "link", message: "This session has no link.") }
  let openedAt = Date()
  NSWorkspace.shared.open(link)

  var claude: NSRunningApplication?
  var app: AXUIElement?
  // The app writes down when each session was last on screen.
  func isShown() -> Bool {
    guard attribute(app!, kAXFrontmostAttribute) as? Bool == true else { return false }
    let focusedAt = { (session: [String: Any]) in (session["lastFocusedAt"] as? Double ?? 0) / 1000 }
    let latest = jsonFiles(job.desktopDir).max { focusedAt($0) < focusedAt($1) }
    guard let latest, latest["sessionId"] as? String == job.sessionId else { return false }
    // Already the last one on screen, it may not be noted again; then give the link time to open it.
    return focusedAt(latest) >= openedAt.timeIntervalSince1970 || Date().timeIntervalSince(openedAt) > 2.5
  }
  func messageBox() -> AXUIElement? {
    guard let focused = attribute(app!, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
    let element = focused as! AXUIElement
    guard let mark = job.box, attribute(element, kAXRoleAttribute) as? String == kAXTextAreaRole else { return nil }
    return labels(element).contains(mark) ? element : nil
  }
  func allBoxes() -> [AXUIElement] {
    guard let window = attribute(app!, kAXFocusedWindowAttribute) else { return [] }
    return textBoxes(in: window as! AXUIElement)
  }
  func content(_ box: AXUIElement) -> String {
    let value = attribute(box, kAXValueAttribute) as? String ?? ""
    let placeholder = attribute(box, kAXPlaceholderValueAttribute) as? String ?? ""
    return letters(value) == letters(placeholder) ? "" : letters(value)
  }

  guard wait(8, until: {
    if app == nil, let running = NSRunningApplication.runningApplications(withBundleIdentifier: CLAUDE).first {
      claude = running
      app = AXUIElementCreateApplication(running.processIdentifier)
      // Without this the app describes nothing inside its window.
      AXUIElementSetAttributeValue(app!, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    return app != nil && isShown()
  }) else { throw Failure(code: "session", message: "The Claude app did not show that session.") }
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
  guard wait(2, until: { messageBox() != nil }), isShown(), let box = messageBox() else {
    throw Failure(code: "box", message: "The session's message box is not ready for typing.")
  }
  guard content(box).isEmpty else { throw Failure(code: "draft", message: "There is already text in that session's message box.") }

  let source = CGEventSource(stateID: .privateState)
  func press(_ key: CGKeyCode, _ flags: CGEventFlags = []) {
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down)
      event?.flags = flags
      event?.postToPid(claude!.processIdentifier)
    }
  }

  let clipboard = NSPasteboard.general
  let previous = clipboard.string(forType: .string)
  clipboard.clearContents()
  clipboard.setString(job.text, forType: .string)
  press(KEY_V, .maskCommand)
  // From here on a failure leaves the text on the clipboard, to paste by hand.
  guard wait(3, until: { content(box) == letters(job.text) }) else {
    throw Failure(code: "paste", message: "The message box does not hold exactly your message, so it was not sent. Check it there.")
  }
  if isPromptOpen() { throw promptOpen }
  guard isShown(), messageBox() == box else {
    throw Failure(code: "session", message: "The Claude app moved to something else, so your message was not sent.")
  }
  press(KEY_RETURN)
  guard wait(4, until: { content(box).isEmpty }) else {
    throw Failure(code: "return", message: "Your message is in the session's message box, but Return did not send it.")
  }
  clipboard.clearContents()
  if let previous { clipboard.setString(previous, forType: .string) }
}

let paths = CommandLine.arguments
guard paths.count == 3 else { exit(2) }
var result: [String: Any]
let before = NSWorkspace.shared.frontmostApplication
do {
  try send(JSONDecoder().decode(Job.self, from: Data(contentsOf: URL(fileURLWithPath: paths[1]))))
  result = ["ok": true]
  before?.activate()
} catch let failure as Failure {
  result = ["ok": false, "code": failure.code, "error": failure.message]
} catch {
  result = ["ok": false, "code": "job", "error": "\(error)"]
}
try JSONSerialization.data(withJSONObject: result).write(to: URL(fileURLWithPath: paths[2]))

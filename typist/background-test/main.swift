// Finds out whether a message can be sent to a Claude session while another app stays in front. The
// hub does not use this. Start it with run.sh, which builds it together with the helper's own code
// from ../main.swift, up to the line where that program starts.
//
// Usage: main which|send|switch <report.txt> <claude folder> [session id]
//   which   says which session the Claude app had on screen last
//   send    sends a test message to that session, which has to be on screen already
//   switch  opens that session from another one, then sends it a test message
import AppKit
import ApplicationServices

struct Session {
  let id, cliId, title: String
  let focusedAt: Double
}

struct Stop: Error {
  let reason: String
}

let MESSAGE_BOX = "Prompt"
let SEND_NAMES: Set<String> = ["send", "sendmessage", "sendprompt", "submit"]

// Counts how often the Claude app comes to the front, however briefly.
final class FrontWatch: NSObject {
  private(set) var count = 0

  override init() {
    super.init()
    NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(activated), name: NSWorkspace.didActivateApplicationNotification, object: nil)
  }

  @objc private func activated(_ note: Notification) {
    let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    if app?.bundleIdentifier == CLAUDE { count += 1 }
  }
}

final class Tester {
  let report: URL
  let claudeFolder: String
  let desktopFolder = NSHomeDirectory() + "/Library/Application Support/Claude/claude-code-sessions"
  let watch = FrontWatch()
  let claude: NSRunningApplication
  let app: AXUIElement

  init(report: URL, claudeFolder: String) throws {
    guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: CLAUDE).first else { throw Stop(reason: "The Claude app is not running.") }
    (self.report, self.claudeFolder, claude) = (report, claudeFolder, running)
    app = AXUIElementCreateApplication(running.processIdentifier)
  }

  // Written line by line, so that the report also says how far a test got that did not finish.
  func say(_ line: String) {
    let old = (try? String(contentsOf: report, encoding: .utf8)) ?? ""
    try? (old + line + "\n").write(to: report, atomically: true, encoding: .utf8)
  }

  func sessions() -> [Session] {
    jsonFiles(desktopFolder).compactMap { file in
      guard let id = file["sessionId"] as? String,
            let cliId = file["cliSessionId"] as? String ?? (file["priorCliSessionIds"] as? [String])?.last else { return nil }
      return Session(id: id, cliId: cliId, title: file["title"] as? String ?? "Untitled session", focusedAt: (file["lastFocusedAt"] as? Double ?? 0) / 1000)
    }.sorted { $0.focusedAt > $1.focusedAt }
  }

  func isInFront() -> Bool { attribute(app, kAXFrontmostAttribute) as? Bool == true }

  var window: AXUIElement? {
    (attribute(app, kAXFocusedWindowAttribute) ?? attribute(app, kAXMainWindowAttribute) ?? elements(app, kAXWindowsAttribute).first).map { $0 as! AXUIElement }
  }

  // MARK: Opening a session

  func names(_ element: AXUIElement) -> [String] {
    [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(element, $0) as? String }.filter { !$0.isEmpty }
  }

  func pressInSidebar(_ session: Session) -> Bool {
    guard let window else { return false }
    let title = letters(session.title)
    let rows = search(window, key: "AXControlSearchKey", limit: 5000, roles: BUTTONS) + search(window, key: "AXLinkSearchKey", limit: 5000, roles: ["AXLink"])
    let matches = title.isEmpty ? [] : rows.filter { spoken($0).contains(title) }
    say("  buttons or links with exactly that title: \(matches.count)")
    guard matches.count == 1 else { return false }
    let error = AXUIElementPerformAction(matches[0], kAXPressAction as CFString)
    say("  pressed it: \(error == .success ? "yes" : "no, error \(error.rawValue)")")
    return error == .success
  }

  // The app writes down when each session was last on screen. Whether it does so in the background
  // is one of the things to find out.
  func waitUntilShown(_ session: Session, since: Date) -> Bool {
    let isShown = wait(6) {
      guard let latest = self.sessions().first else { return false }
      return latest.id == session.id && latest.focusedAt >= since.timeIntervalSince1970 - 0.5
    }
    say("  the app noted it as on screen: \(isShown ? "yes" : "no")")
    return isShown
  }

  func open(_ session: Session, from other: Session) throws {
    say("Opening the session by its row in the sidebar:")
    var before = watch.count
    var started = Date()
    if pressInSidebar(session), waitUntilShown(session, since: started) {
      say("Going back the same way, to try the link:")
      started = Date()
      if pressInSidebar(other) { _ = waitUntilShown(other, since: started) }
    }
    sayFront(since: before)

    say("Opening the session by its link, asking macOS to leave Claude in the background:")
    before = watch.count
    started = Date()
    let quietly = NSWorkspace.OpenConfiguration()
    quietly.activates = false
    guard let link = URL(string: "claude://claude.ai/epitaxy/\(session.id)") else { throw Stop(reason: "This session has no link.") }
    NSWorkspace.shared.open(link, configuration: quietly, completionHandler: nil)
    let isShown = waitUntilShown(session, since: started)
    _ = wait(1)
    sayFront(since: before)
    guard isShown else { throw Stop(reason: "The hub could not be sure that the right session was on screen, so no message was sent.") }
    guard !isInFront() else { throw Stop(reason: "The link brought Claude to the front, so sending in the background could not be tested here.") }
  }

  func sayFront(since count: Int) {
    say("  Claude came to the front: \(watch.count > count || isInFront() ? "YES" : "no")")
  }

  // MARK: Sending

  func content(_ box: AXUIElement) -> String {
    let value = letters(attribute(box, kAXValueAttribute) as? String ?? "")
    return value == letters(attribute(box, kAXPlaceholderValueAttribute) as? String ?? "") ? "" : value
  }

  func messageBox() -> AXUIElement? {
    let boxes = (window.map(textBoxes) ?? []).filter { labels($0).contains(MESSAGE_BOX) }
    return boxes.count == 1 ? boxes[0] : nil
  }

  func hasFocus(_ box: AXUIElement) -> Bool {
    if attribute(box, kAXFocusedAttribute) as? Bool == true { return true }
    guard let focused = attribute(app, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
    return (focused as! AXUIElement) == box
  }

  func press(_ key: CGKeyCode, _ flags: CGEventFlags = []) {
    let source = CGEventSource(stateID: .privateState)
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down)
      event?.flags = flags
      event?.postToPid(claude.processIdentifier)
    }
  }

  // Paste in the menu bar, found by its key because its name depends on the language.
  func pasteItem() -> AXUIElement? {
    guard let bar = attribute(app, kAXMenuBarAttribute) else { return nil }
    let items = elements(bar as! AXUIElement, kAXChildrenAttribute).flatMap { elements($0, kAXChildrenAttribute) }.flatMap { elements($0, kAXChildrenAttribute) }
    return items.first { attribute($0, kAXMenuItemCmdCharAttribute) as? String == "V" && (attribute($0, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue == 0 }
  }

  // The smallest part of the window around the message box that has a button to send in it.
  func sendButton(near box: AXUIElement) -> (button: AXUIElement?, seen: [String]) {
    var (parent, seen): (AXUIElement?, [String]) = (box, [])
    for _ in 0..<8 {
      parent = parent.flatMap { attribute($0, kAXParentAttribute) }.map { $0 as! AXUIElement }
      guard let parent else { break }
      let buttons = subtree(parent).filter { attribute($0, kAXRoleAttribute) as? String == kAXButtonRole }
      if let found = buttons.first(where: { spoken($0).contains { SEND_NAMES.contains($0.lowercased()) } }) { return (found, seen) }
      if seen.isEmpty { seen = buttons.map { names($0).first ?? "(no name)" } }
    }
    return (nil, seen)
  }

  func isDelivered(_ code: String, to session: Session) -> Bool {
    let projects = claudeFolder + "/projects"
    let folders = (try? FileManager.default.contentsOfDirectory(atPath: projects)) ?? []
    // The first message after the session was cleared starts another transcript.
    let ids = Set([session.cliId] + sessions().filter { $0.id == session.id }.map(\.cliId))
    return folders.contains { folder in
      ids.contains { id in (try? Data(contentsOf: URL(fileURLWithPath: "\(projects)/\(folder)/\(id).jsonl")))?.range(of: Data(code.utf8)) != nil }
    }
  }

  func send(to session: Session) throws {
    let idle = Job(link: "", sessionId: session.id, cliSessionId: session.cliId, desktopDir: desktopFolder, liveDir: claudeFolder + "/sessions", text: nil, box: nil, questions: nil)
    let code = "T" + String(UUID().uuidString.prefix(8))
    let text = "This is a test of the session hub, code \(code). Reply with one word: received"
    say("Sending test message \(code):")
    let before = watch.count
    defer { sayFront(since: before) }

    func check() throws {
      if isPromptOpen(idle) { throw Stop(reason: "Claude is showing a prompt in that session. Answer it there first.") }
      guard sessions().first?.id == session.id else { throw Stop(reason: "Another session is on screen now, so the test stopped.") }
    }
    try check()
    var found: AXUIElement?
    _ = wait(4) { found = self.messageBox(); return found != nil }
    guard let box = found else {
      let seen = (window.map(textBoxes) ?? []).map { labels($0) }
      throw Stop(reason: "There is not exactly one message box in Claude's window. Text boxes: \(seen)")
    }
    guard content(box).isEmpty else { throw Stop(reason: "There is already text in the message box. Empty it and start again.") }
    AXUIElementSetAttributeValue(box, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    let isFocused = wait(1) { self.hasFocus(box) }
    say("  the message box takes the focus: \(isFocused ? "yes" : "no")")

    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    // Setting the value comes last: the app may show such a text without knowing of it.
    let ways: [(name: String, needsFocus: Bool, put: () -> Bool)] = [
      ("Paste in the menu bar", true, { self.pasteItem().map { AXUIElementPerformAction($0, kAXPressAction as CFString) == .success } ?? false }),
      ("Command-V", true, { self.press(KEY_V, .maskCommand); return true }),
      ("replacing the selected text", false, { AXUIElementSetAttributeValue(box, kAXSelectedTextAttribute as CFString, text as CFString) == .success }),
      ("setting the text", false, { AXUIElementSetAttributeValue(box, kAXValueAttribute as CFString, text as CFString) == .success })
    ]
    for way in ways {
      if way.needsFocus, !hasFocus(box) {
        say("  \(way.name): left out, the box has no focus")
        continue
      }
      try check()
      let isTaken = way.put()
      var isIn = wait(2) { self.content(box) == letters(text) }
      // The app may undo what it did not do itself.
      if isIn {
        _ = wait(0.7)
        isIn = content(box) == letters(text)
      }
      say("  \(way.name): \(isIn ? "the text is in the box" : isTaken ? "no text arrived" : "refused")")
      if isIn {
        try check()
        if try pressSend(box, code, session) { return say("RESULT: sent by \(way.name)") }
      }
      try empty(box)
    }
    throw Stop(reason: "No way of sending worked.")
  }

  func pressSend(_ box: AXUIElement, _ code: String, _ session: Session) throws -> Bool {
    let (button, seen) = sendButton(near: box)
    if let button {
      let isEnabled = attribute(button, kAXEnabledAttribute) as? Bool != false
      say("    Send button: found\(isEnabled ? "" : ", but it cannot be pressed")")
      if isEnabled {
        AXUIElementPerformAction(button, kAXPressAction as CFString)
        if try hasLeft(box, code, session, by: "the Send button") { return true }
      }
    } else {
      say("    Send button: not found. Buttons near the box: \(seen.prefix(12).map { String($0.prefix(40)) })")
    }
    guard hasFocus(box) else {
      say("    Return: left out, the box has no focus")
      return false
    }
    press(KEY_RETURN)
    return try hasLeft(box, code, session, by: "Return")
  }

  // Once the box is empty the message may be on its way, so nothing is sent a second time then.
  func hasLeft(_ box: AXUIElement, _ code: String, _ session: Session, by way: String) throws -> Bool {
    guard wait(3, until: { self.content(box).isEmpty }) else {
      say("    \(way): the text is still in the box")
      return false
    }
    guard wait(15, until: { self.isDelivered(code, to: session) }) else {
      throw Stop(reason: "\(way) emptied the box, but the message is not in the session's transcript. Look in the chat for \(code).")
    }
    say("    \(way): the message is in the session's transcript")
    return true
  }

  func empty(_ box: AXUIElement) throws {
    if content(box).isEmpty { return }
    AXUIElementSetAttributeValue(box, kAXValueAttribute as CFString, "" as CFString)
    guard wait(2, until: { self.content(box).isEmpty }) else { throw Stop(reason: "The test text is still in the message box. Delete it there.") }
  }

  func run(_ mode: String, _ id: String) throws {
    let ask = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    guard AXIsProcessTrustedWithOptions(ask) else { throw Stop(reason: "PERMISSION") }
    // Without this the app describes nothing inside its window.
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    let all = sessions()
    guard let session = all.first(where: { $0.id == id }), let latest = all.first else { throw Stop(reason: "This session is gone.") }
    guard !isInFront() else { throw Stop(reason: "Claude is in front. Click on this window, not on Claude, before you press Return.") }
    if mode == "switch" {
      guard latest.id != id else { throw Stop(reason: "The test session is still the one on screen. Click on another session in Claude first.") }
      try open(session, from: latest)
    }
    try send(to: session)
  }
}

let arguments = CommandLine.arguments
guard arguments.count >= 4 else { exit(2) }
let reportFile = URL(fileURLWithPath: arguments[2])
do {
  let tester = try Tester(report: reportFile, claudeFolder: arguments[3])
  if arguments[1] == "which" {
    guard let latest = tester.sessions().first else { throw Stop(reason: "The Claude app has no sessions on this Mac.") }
    tester.say("\(latest.id)\t\(latest.title)")
  } else {
    do {
      try tester.run(arguments[1], arguments.count > 4 ? arguments[4] : "")
    } catch let stop as Stop {
      tester.say(stop.reason == "PERMISSION" ? "PERMISSION" : "RESULT: stopped. \(stop.reason)")
    }
  }
} catch let stop as Stop {
  try? "STOP \(stop.reason)\n".write(to: reportFile, atomically: true, encoding: .utf8)
}

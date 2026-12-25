import AppKit
import Carbon
import WebKit

// Shows the hub's page in a window of its own. It starts the server unless one is running already,
// and on quitting stops only the server it started. Closing the window keeps the hub running.
@MainActor
final class Hub: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
  let webView = WKWebView()
  let window: NSWindow
  private(set) var server: Process?
  private let folder: URL
  private let home: URL
  private let openOutside: (URL) -> Void
  private var isConnecting = false
  private var isQuitting = false

  private var log: URL { folder.appending(path: "data/server.log") }

  init(folder: URL, port: Int, openOutside: @escaping (URL) -> Void = { NSWorkspace.shared.open($0) }) {
    self.folder = folder
    self.openOutside = openOutside
    home = URL(string: "http://localhost:\(port)/")!
    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1200, height: 820),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    super.init()
    window.title = "Claude Session Hub"
    window.isReleasedWhenClosed = false
    window.contentMinSize = NSSize(width: 380, height: 420)
    window.contentView = webView
    window.center()
    window.setFrameAutosaveName("Hub")
    webView.navigationDelegate = self
    webView.uiDelegate = self
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.mainMenu = menu()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    listenForShortcut()
    connect()
  }

  // Shift-Command-L, in any app. A Carbon hot key needs no permission from macOS, unlike an event monitor.
  // It goes by the key's place on the keyboard, so it also works while another input language is on.
  private func listenForShortcut() {
    var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetEventDispatcherTarget(), { _, _, hub in
      guard let hub else { return OSStatus(eventNotHandledErr) }
      MainActor.assumeIsolated { Unmanaged<Hub>.fromOpaque(hub).takeUnretainedValue().show() }
      return noErr
    }, 1, &pressed, Unmanaged.passUnretained(self).toOpaque(), nil)
    var hotKey: EventHotKeyRef?
    let status = RegisterEventHotKey(
      UInt32(kVK_ANSI_L), UInt32(cmdKey | shiftKey), EventHotKeyID(signature: 0x4855_4221, id: 1),
      GetEventDispatcherTarget(), 0, &hotKey)
    if status != noErr { NSLog("Shift-Command-L is not available: \(status)") }
  }

  private func show() {
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    // Plain activate() is only a request, which macOS may turn down while another app is in front.
    NSApp.activate(ignoringOtherApps: true)
  }

  func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
    window.makeKeyAndOrderFront(nil)
    return false
  }

  // The server may have been stopped from a terminal in the meantime.
  func applicationDidBecomeActive(_ notification: Notification) {
    Task { if webView.url?.host() == home.host(), await !isUp() { connect() } }
  }

  func applicationWillTerminate(_ notification: Notification) {
    isQuitting = true
    guard let server, server.isRunning else { return }
    server.terminate()
    server.waitUntilExit()
  }

  @objc func connect() {
    if isConnecting { return }
    isConnecting = true
    Task {
      defer { isConnecting = false }
      if await !isUp() {
        webView.loadHTMLString("<meta name='color-scheme' content='light dark'><body style='font:15px system-ui;display:grid;place-items:center;height:90vh'><div style='text-align:center'>Starting the hub…<p style='opacity:.7'>If macOS asks about your Documents folder, choose Allow: the hub is kept there.", baseURL: nil)
        do { try await startServer() } catch {
          return fail("\(error.localizedDescription)\n\nIf you did not allow the app into your Documents folder: System Settings, Privacy & Security, Files & Folders, Claude Session Hub.")
        }
        while await !isUp() {
          guard server?.isRunning == true else { return fail(endOfLog()) }
          try? await Task.sleep(for: .milliseconds(200))
        }
      }
      webView.load(URLRequest(url: home))
    }
  }

  // Only a refused connection means that nothing is running: a slow answer must not start a second server.
  private func isUp() async -> Bool {
    do {
      _ = try await URLSession.shared.data(for: URLRequest(url: home, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5))
      return true
    } catch {
      return (error as? URLError)?.code != .cannotConnectToHost
    }
  }

  // Through the user's own shell, which knows where `node` and `claude` are. An app does not.
  private func startServer() async throws {
    // The first touch of the folder waits until macOS has asked the user, so it must not hold up the window.
    let output = try await Task.detached { [log] in
      try FileManager.default.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data().write(to: log)
      return try FileHandle(forWritingTo: log)
    }.value
    let process = Process()
    process.executableURL = URL(filePath: "/bin/zsh")
    process.arguments = ["-lic", "exec node server.js"]
    process.currentDirectoryURL = folder
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = output
    process.terminationHandler = { _ in
      Task { @MainActor in if !self.isConnecting, !self.isQuitting { self.fail(self.endOfLog()) } }
    }
    try process.run()
    server = process
  }

  private func endOfLog() -> String {
    let text = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
    return text.isEmpty ? "It gave no reason. Its folder is \(folder.path)." : String(text.suffix(600))
  }

  private func fail(_ reason: String) {
    if window.attachedSheet != nil { return }
    let alert = NSAlert()
    alert.messageText = "The hub's server is not running"
    alert.informativeText = reason
    alert.addButton(withTitle: "Try Again")
    alert.addButton(withTitle: "Quit")
    window.makeKeyAndOrderFront(nil)
    alert.beginSheetModal(for: window) { answer in
      if answer == .alertFirstButtonReturn { self.connect() } else { NSApp.terminate(nil) }
    }
  }

  // Links to a session go to the Claude app, and all others to the browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    guard let url = action.request.url else { return .cancel }
    let isOurs = url.scheme == "about" || (url.host() == home.host() && url.port == home.port)
    if isOurs { return .allow }
    leave(to: url)
    return .cancel
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url { leave(to: url) }
    return nil
  }

  private func leave(to url: URL) {
    if ["https", "http", "claude"].contains(url.scheme) { openOutside(url) }
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { connect() }

  // Without an Edit menu, copy and paste have no keys.
  private func menu() -> NSMenu {
    let bar = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) {
      let menu = NSMenu(title: title)
      menu.items = items
      let holder = NSMenuItem()
      holder.submenu = menu
      bar.addItem(holder)
    }
    func item(_ title: String, _ action: Selector, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
      item.keyEquivalentModifierMask = modifiers
      return item
    }
    let reload = item("Reload", #selector(connect), "r")
    reload.target = self
    add("Claude Session Hub", [
      item("Hide Claude Session Hub", #selector(NSApplication.hide(_:)), "h"),
      item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
      .separator(),
      item("Quit Claude Session Hub", #selector(NSApplication.terminate(_:)), "q")
    ])
    add("Edit", [
      item("Undo", Selector(("undo:")), "z"),
      item("Redo", Selector(("redo:")), "z", [.command, .shift]),
      .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"),
      item("Copy", #selector(NSText.copy(_:)), "c"),
      item("Paste", #selector(NSText.paste(_:)), "v"),
      item("Select All", #selector(NSText.selectAll(_:)), "a")
    ])
    add("View", [reload, item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
    add("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
      item("Close", #selector(NSWindow.performClose(_:)), "w")
    ])
    return bar
  }
}

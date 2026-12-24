import AppKit

MainActor.assumeIsolated {
  let folder = Bundle.main.object(forInfoDictionaryKey: "HubFolder") as! String
  let port = ProcessInfo.processInfo.environment["PORT"].flatMap { Int($0) } ?? 4123
  let hub = Hub(folder: URL(filePath: folder), port: port)
  // The application does not hold on to its delegate.
  withExtendedLifetime(hub) {
    NSApplication.shared.delegate = hub
    NSApplication.shared.run()
  }
}

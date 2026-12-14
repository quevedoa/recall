import SwiftUI

@main
struct RecallApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

enum AppConfig {
    /// The Recall server, from the `RECALL_SERVER_URL` build setting (see project.yml).
    static let serverURL: URL = {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "RecallServerURL") as? String,
              let url = URL(string: value), url.host() != nil
        else { fatalError("RecallServerURL is missing from Info.plist") }
        return url
    }()
}

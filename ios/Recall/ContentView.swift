import SwiftUI
import UIKit
import WebKit

struct ContentView: View {
    @StateObject private var shell = WebShell(serverURL: AppConfig.serverURL)
    @Environment(\.scenePhase) private var scenePhase
    @State private var wentToBackground = false

    var body: some View {
        ZStack {
            WebContainer(shell: shell)
                .ignoresSafeArea()

            if shell.phase == .loading && !shell.hasLoaded {
                ProgressView()
                    .controlSize(.large)
            }

            if case .offline(let problem) = shell.phase {
                OfflineView(problem: problem, isRetrying: shell.isRetrying, retry: shell.retry)
                    .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.2), value: shell.phase)
        .onAppear { shell.start() }
        .onChange(of: scenePhase) { _, phase in
            // Only a real trip to the background counts; pulling down Control Center just goes inactive.
            if phase == .background {
                wentToBackground = true
            } else if phase == .active, wentToBackground {
                wentToBackground = false
                shell.returnedToForeground()
            }
        }
    }
}

/// Hosts the shell's web view. The top edge stops at the safe area, because the web app pads only the
/// bottom and sides with `env(safe-area-inset-*)`; the band under the status bar shows the page's
/// theme colour instead. The other edges run to the screen edge, and with `viewport-fit=cover` the
/// page receives those insets.
private struct WebContainer: UIViewControllerRepresentable {
    @ObservedObject var shell: WebShell

    func makeUIViewController(context: Context) -> WebViewController {
        WebViewController(webView: shell.webView)
    }

    func updateUIViewController(_ controller: WebViewController, context: Context) {
        controller.view.backgroundColor = shell.themeColor ?? UIColor(named: "Background")
    }
}

final class WebViewController: UIViewController {
    private let webView: WKWebView

    init(webView: WKWebView) {
        self.webView = webView
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(named: "Background")
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }
}

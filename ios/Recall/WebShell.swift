import Network
import OSLog
import UIKit
import WebKit

private let log = Logger(subsystem: "com.quevedoa.recall", category: "shell")

/// Owns the web view that runs Recall, and decides when to show the offline screen and when to reload.
@MainActor
final class WebShell: NSObject, ObservableObject {
    enum Phase: Equatable {
        case loading
        case ready
        case offline(ConnectionProblem)
    }

    @Published private(set) var phase: Phase = .loading
    /// Whether any page has finished loading yet (the first load shows a spinner, later ones don't).
    @Published private(set) var hasLoaded = false
    @Published private(set) var isRetrying = false
    /// The page's `theme-color`, shown under the status bar.
    @Published private(set) var themeColor: UIColor?

    let webView: WKWebView
    private let serverURL: URL
    private var started = false
    /// Build stamp of the page currently in the web view; nil until known.
    private var runningBuild: String?
    /// Whether Retry must load the page again. When only a reachability check failed (on returning to the
    /// foreground), the page underneath is intact and is kept, along with anything unsaved in it.
    private var retryReloads = true
    private var foregroundCheck: Task<Void, Never>?
    private var themeObservation: NSKeyValueObservation?
    private let pathMonitor = NWPathMonitor()

    init(serverURL: URL) {
        self.serverURL = serverURL

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.applicationNameForUserAgent = "Mobile/15E148 RecallShell/1"
        config.userContentController.addUserScript(
            WKUserScript(source: Self.noZoomScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        webView = WKWebView(frame: .zero, configuration: config)

        super.init()

        webView.navigationDelegate = self
        webView.uiDelegate = self
        // Transparent until the page paints, so the launch colour shows instead of a white flash.
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // Let the page see the safe-area insets via env() (viewport-fit=cover) rather than having the
        // scroll view inset itself.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // No rubber-band bounce past either end of the page: it drags the pinned bottom bar with it.
        webView.scrollView.bounces = false
        // Edge swipes go back/forward through the app's hash routes, as in Safari.
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = false
        // Allow Safari's Web Inspector (Develop menu) to attach; there is no console on the phone otherwise.
        webView.isInspectable = true

        themeObservation = webView.observe(\.themeColor, options: [.initial, .new]) { [weak self] webView, _ in
            MainActor.assumeIsolated { self?.themeColor = webView.themeColor }
        }
    }

    // MARK: - Lifecycle

    func start() {
        guard !started else { return }
        started = true
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.networkBecameAvailable() }
        }
        pathMonitor.start(queue: .main)
        load(serverURL)
    }

    /// Called when the app comes back from the background.
    func returnedToForeground() {
        switch phase {
        case .loading:
            break
        case .offline:
            retry()
        case .ready:
            foregroundCheck?.cancel()
            // Tailscale can take a moment to reconnect after the phone wakes, so allow a second attempt.
            foregroundCheck = Task { await checkServer(attempts: 2) }
        }
    }

    func retry() {
        guard case .offline = phase, !isRetrying else { return }
        isRetrying = true
        if retryReloads {
            // Reload where the user was (e.g. an open note), not just the home page.
            load(webView.url.flatMap { isServer($0) ? $0 : nil } ?? serverURL)
        } else {
            Task {
                await checkServer(attempts: 1)
                isRetrying = false
            }
        }
    }

    /// Switching Tailscale on (or rejoining Wi-Fi) changes the network path; retry straight away.
    private func networkBecameAvailable() {
        if case .offline = phase, !isRetrying { retry() }
    }

    private func load(_ url: URL) {
        if !hasLoaded { phase = .loading }
        runningBuild = nil
        webView.load(URLRequest(url: url, timeoutInterval: 15))
    }

    // MARK: - Build stamp

    /// Checks that the server is reachable and reloads the page if the server has a newer build.
    /// If every attempt fails, shows the offline screen over the (kept) page.
    private func checkServer(attempts: Int) async {
        var lastError: Error?
        for attempt in 0..<attempts {
            if attempt > 0 { try? await Task.sleep(for: .seconds(1.5)) }
            if Task.isCancelled { return }
            do {
                let latest = try await BuildStamp.fetch(from: serverURL)
                log.info("Server build \(latest ?? "unknown", privacy: .public), page build \(self.runningBuild ?? "unknown", privacy: .public)")
                if case .offline = phase { phase = .ready }
                if let latest, let running = runningBuild, latest != running {
                    log.info("New build on the server; reloading")
                    runningBuild = nil
                    webView.reloadFromOrigin()
                } else {
                    webView.evaluateJavaScript("window.dispatchEvent(new Event('recall:foreground'))", completionHandler: nil)
                }
                return
            } catch {
                lastError = error
            }
        }
        if let lastError, !Task.isCancelled, phase != .loading {
            log.error("Server unreachable: \(lastError.localizedDescription, privacy: .public)")
            showOffline(ConnectionProblem(error: lastError), reloadOnRetry: false)
        }
    }

    /// Records which build the freshly loaded page is running: its own log line, or failing that, the server's.
    private func recordRunningBuild() {
        webView.evaluateJavaScript(BuildStamp.runningPageScript) { [weak self] result, _ in
            guard let self else { return }
            if let build = result as? String {
                log.info("Page build \(build, privacy: .public)")
                self.runningBuild = build
            } else {
                Task { self.runningBuild = try? await BuildStamp.fetch(from: self.serverURL) }
            }
        }
    }

    // MARK: - Helpers

    private func showOffline(_ problem: ConnectionProblem, reloadOnRetry: Bool) {
        phase = .offline(problem)
        retryReloads = reloadOnRetry
        isRetrying = false
    }

    private func isServer(_ url: URL) -> Bool {
        url.scheme == serverURL.scheme && url.host() == serverURL.host() && url.port == serverURL.port
    }

    private func openExternally(_ url: URL) {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    /// Pins the page at 100%: no pinch zoom, no double-tap zoom and no zoom when focusing a small input.
    /// It rewrites the page's viewport (keeping viewport-fit=cover) from outside, so the web app is unchanged.
    private static let noZoomScript = """
        (() => {
          let meta = document.querySelector('meta[name="viewport"]');
          if (!meta) {
            meta = document.createElement("meta");
            meta.name = "viewport";
            document.head.append(meta);
          }
          meta.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";
          const style = document.createElement("style");
          style.textContent = "html { touch-action: manipulation; }";
          document.head.append(style);
        })();
        """
}

// MARK: - WKNavigationDelegate

extension WebShell: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url,
              navigationAction.targetFrame?.isMainFrame ?? true,
              !isServer(url),
              !["about", "blob", "data"].contains(url.scheme ?? "")
        else { return .allow }
        // Links to other sites (and mailto:, tel:) open in their own apps rather than replacing Recall.
        openExternally(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        // `tailscale serve` answers 502 while Recall itself is down.
        if navigationResponse.isForMainFrame,
           let status = (navigationResponse.response as? HTTPURLResponse)?.statusCode, status >= 500 {
            showOffline(.serverError(status), reloadOnRetry: true)
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        phase = .ready
        hasLoaded = true
        isRetrying = false
        retryReloads = true
        recordRunningBuild()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    private func navigationFailed(_ error: Error) {
        let error = error as NSError
        // Superseded by another load, or stopped by our own response policy (which already showed the screen).
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
        log.error("Navigation failed: \(error.localizedDescription, privacy: .public)")
        if error.domain == NSURLErrorDomain || phase != .ready {
            showOffline(ConnectionProblem(error: error), reloadOnRetry: true)
        }
        isRetrying = false
    }

    /// iOS may kill the web content process while the app is in the background; bring the page back.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        log.error("Web content process terminated; reloading")
        if webView.url != nil { webView.reload() } else { load(serverURL) }
    }
}

// MARK: - WKUIDelegate

extension WebShell: WKUIDelegate {
    /// `target=_blank` and `window.open`: Recall's own pages load here, anything else opens externally.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isServer(url) { webView.load(navigationAction.request) } else { openExternally(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async {
        _ = await presentDialog(message, cancellable: false)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await presentDialog(message, cancellable: true)
    }

    private func presentDialog(_ message: String, cancellable: Bool) async -> Bool {
        guard var presenter = webView.window?.rootViewController else { return false }
        while let next = presenter.presentedViewController { presenter = next }
        return await withCheckedContinuation { continuation in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            if cancellable {
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in continuation.resume(returning: false) })
            }
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in continuation.resume(returning: true) })
            presenter.present(alert, animated: true)
        }
    }
}

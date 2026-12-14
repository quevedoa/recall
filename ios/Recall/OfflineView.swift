import SwiftUI

/// Why the server could not be reached, phrased for the offline screen.
enum ConnectionProblem: Equatable {
    /// No network at all.
    case noInternet
    /// The tailnet name did not resolve or the server did not answer: usually Tailscale is off.
    case unreachable
    /// Reached the server, but it answered with an error (e.g. 502 while Recall restarts).
    case serverError(Int)

    init(error: Error) {
        if let server = error as? BuildStamp.ServerError {
            self = .serverError(server.status)
            return
        }
        let code = (error as NSError).domain == NSURLErrorDomain ? (error as NSError).code : 0
        self = code == NSURLErrorNotConnectedToInternet || code == NSURLErrorDataNotAllowed ? .noInternet : .unreachable
    }

    var symbol: String {
        switch self {
        case .noInternet: "wifi.slash"
        case .unreachable: "network.slash"
        case .serverError: "exclamationmark.icloud"
        }
    }

    var title: String {
        switch self {
        case .noInternet: "You're offline"
        case .unreachable: "Can't reach Recall"
        case .serverError: "Recall isn't responding"
        }
    }

    var message: String {
        switch self {
        case .noInternet:
            "Connect to Wi-Fi or mobile data, check that Tailscale is on, then try again."
        case .unreachable:
            "Check that Tailscale is connected on this iPhone and that the Recall server is running."
        case .serverError(let status):
            "The server answered with an error (\(status)). It may be restarting; try again in a moment."
        }
    }
}

struct OfflineView: View {
    let problem: ConnectionProblem
    let isRetrying: Bool
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: problem.symbol)
                .font(.system(size: 52, weight: .light))
                .foregroundStyle(.secondary)
                .padding(.bottom, 6)
            Text(problem.title)
                .font(.title2.weight(.semibold))
            Text(problem.message)
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button(action: retry) {
                ZStack {
                    Text("Retry").opacity(isRetrying ? 0 : 1)
                    if isRetrying { ProgressView().tint(Color("Background")) }
                }
                .frame(minWidth: 140)
                // Like the web app's --on-accent: paper on the light accent, ink on the dark one.
                .foregroundStyle(Color("Background"))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(isRetrying)
            .padding(.top, 12)
        }
        .padding(32)
        .frame(maxWidth: 440)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color("Background").ignoresSafeArea())
    }
}

#Preview("Unreachable") {
    OfflineView(problem: .unreachable, isRetrying: false) {}
}

#Preview("Server error") {
    OfflineView(problem: .serverError(502), isRetrying: true) {}
}

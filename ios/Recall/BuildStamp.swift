import Foundation

/// The build stamp that scripts/build-web.mjs bakes into the web bundle (`__BUILD__`, e.g. "2026-12-12T14:31"),
/// which src/web/debug.ts logs as `build=<stamp>` on every page load.
enum BuildStamp {
    /// The server was reached but answered with a 5xx (e.g. `tailscale serve` with Recall stopped).
    struct ServerError: Error {
        let status: Int
    }

    private static let session = URLSession(configuration: .ephemeral)

    /// Reads the stamp from the server's /app.js. The server ignores Range and conditional requests, but the
    /// stamp sits near the start of the bundle, so only the first few kilobytes are downloaded.
    /// Returns nil when the server answered but no stamp was found. Throws when it could not be reached.
    static func fetch(from server: URL) async throws -> String? {
        let request = URLRequest(url: server.appending(path: "app.js"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        let (bytes, response) = try await session.bytes(for: request)
        if let status = (response as? HTTPURLResponse)?.statusCode {
            if status >= 500 { throw ServerError(status: status) }
            if !(200..<300).contains(status) { return nil }
        }
        var head = Data()
        for try await byte in bytes {
            head.append(byte)
            if head.count.isMultiple(of: 4096), let stamp = find(in: head) { return stamp }
            if head.count >= 512 * 1024 { break }
        }
        return find(in: head)
    }

    /// The first quoted ISO-style timestamp in the bundle; esbuild inlines `__BUILD__` as a string literal.
    static func find(in data: Data) -> String? {
        let text = String(decoding: data, as: UTF8.self)
        return text.firstMatch(of: /"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)"/).map { String($0.1) }
    }

    /// Reads the running page's own stamp from the newest `SCRIPT START build=…` line of debug.ts's log.
    static let runningPageScript = """
        (() => {
          try {
            const log = JSON.parse(localStorage.getItem("recall-debug-log") || "[]");
            for (let i = log.length - 1; i >= 0; i--) {
              const m = / SCRIPT START build=(\\S+)/.exec(log[i]);
              if (m) return m[1];
            }
          } catch {}
          return null;
        })()
        """
}

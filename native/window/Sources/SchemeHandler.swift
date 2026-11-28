import Foundation
import CryptoKit
import WebKit

/// Serves the UI from the sealed `Contents/Resources/web/` under `locket://app/` (ARCHITECTURE §15.1): only
/// `/index.html`, `/app.css` and `/app.js`; anything else 403 (another origin or method) or 404 (another path, dot
/// segments, outside the root). No network port, a real origin, and real response headers, so the CSP is a header.
@MainActor
final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "locket"
    static let host = "app"
    static let startURL = URL(string: "locket://app/index.html")!

    /// Everything from our origin only; nothing inline, no eval, no network, no frames, no forms, no workers.
    static let csp = [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'none'",
        "media-src 'none'",
        "object-src 'none'",
        "frame-src 'none'",
        "worker-src 'none'",
        "manifest-src 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
        "base-uri 'none'",
    ].joined(separator: "; ")

    static let files: [String: String] = [
        "/index.html": "text/html; charset=utf-8",
        "/app.css": "text/css; charset=utf-8",
        "/app.js": "text/javascript; charset=utf-8",
    ]

    let root: URL
    private(set) var served: [String] = []
    private(set) var refused: [String] = []

    init(root: URL) {
        self.root = root.standardizedFileURL.resolvingSymlinksInPath()
    }

    static func isOurs(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == scheme && url.host == host && url.port == nil && url.user == nil && url.password == nil
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let url = task.request.url
        guard Self.isOurs(url), let url, (task.request.httpMethod ?? "GET") == "GET" else {
            return fail(task, url, 403)
        }
        // The raw (still percent-encoded) path: `/app.js/` or `/%2E%2E/x` never match an allowed file.
        var path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
        if path.isEmpty || path == "/" { path = "/index.html" }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
        guard let type = Self.files[path], parts.count == 1, let name = parts.first,
              !name.hasPrefix("."), !name.contains("\\") else {
            return fail(task, url, 404)
        }
        let file = root.appendingPathComponent(String(name)).resolvingSymlinksInPath()
        guard file.deletingLastPathComponent().path == root.path, let data = try? Data(contentsOf: file) else {
            return fail(task, url, 404)
        }
        // Verify the exact bytes sent to WebKit against pins embedded in this signed executable. Checking only
        // bundle resources at authentication time would miss a modified page loaded and restored beforehand.
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard WebPins.sha256[String(name)] == digest else { return fail(task, url, 403) }
        let headers = [
            "Content-Type": type,
            "Content-Length": String(data.count),
            "Content-Security-Policy": Self.csp,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Resource-Policy": "same-origin",
            "Referrer-Policy": "no-referrer",
        ]
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        served.append(path)
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    private func fail(_ task: any WKURLSchemeTask, _ url: URL?, _ status: Int) {
        refused.append(url?.absoluteString ?? "<nil>")
        let u = url ?? Self.startURL
        task.didReceive(HTTPURLResponse(url: u, statusCode: status, httpVersion: "HTTP/1.1",
                                        headerFields: ["Content-Length": "0", "Cache-Control": "no-store",
                                                       "Content-Security-Policy": Self.csp])!)
        task.didReceive(Data())
        task.didFinish()
    }
}

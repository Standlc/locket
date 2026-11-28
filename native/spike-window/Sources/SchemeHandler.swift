import Foundation
import WebKit

/// Serves the UI from a read-only directory under a custom scheme: locket://app/<path>. No network port, a real origin
/// (locket://app) and real response headers, so the CSP below is a header, not a <meta>.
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

    static let types: [String: String] = [
        "html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8",
        "svg": "image/svg+xml", "png": "image/png", "woff2": "font/woff2", "json": "application/json",
    ]

    let root: URL
    private(set) var served: [String] = []
    private(set) var refused: [String] = []

    init(root: URL) {
        self.root = root.standardizedFileURL.resolvingSymlinksInPath()
    }

    static func isOurs(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == scheme && url.host == host && url.port == nil && url.user == nil
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let url = task.request.url
        guard Self.isOurs(url), let url, (task.request.httpMethod ?? "GET") == "GET" else {
            return fail(task, url, 403)
        }
        var path = url.path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        guard !parts.isEmpty, !parts.contains(where: { $0 == ".." || $0 == "." || $0.hasPrefix(".") }),
              let type = Self.types[(path as NSString).pathExtension.lowercased()]
        else { return fail(task, url, 404) }
        let file = parts.reduce(root) { $0.appendingPathComponent(String($1)) }.resolvingSymlinksInPath()
        guard file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else { return fail(task, url, 404) }
        var headers = [
            "Content-Type": type,
            "Content-Length": String(data.count),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Opener-Policy": "same-origin",
            "Referrer-Policy": "no-referrer",
        ]
        if type.hasPrefix("text/html") { headers["Content-Security-Policy"] = Self.csp }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        served.append(url.path)
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    private func fail(_ task: any WKURLSchemeTask, _ url: URL?, _ status: Int) {
        refused.append(url?.absoluteString ?? "<nil>")
        let u = url ?? Self.startURL
        task.didReceive(HTTPURLResponse(url: u, statusCode: status, httpVersion: "HTTP/1.1",
                                        headerFields: ["Content-Length": "0", "Cache-Control": "no-store"])!)
        task.didReceive(Data())
        task.didFinish()
    }
}

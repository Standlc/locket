import AppKit
import WebKit

/// JS <-> native bridge.
///
/// JS -> native: `lsBridge.call(msg)` = `webkit.messageHandlers.ls.postMessage(msg)`, a Promise thanks to
/// WKScriptMessageHandlerWithReply. Bridge-level failures reject the Promise (`replyHandler(nil, message)`); daemon
/// answers resolve it as `{ok: true, response}`.
/// native -> JS: `window.__lsPush(msg)` through callAsyncJavaScript with `arguments` (structured, no string building).
/// native -> daemon: one JSON line per connection on <home>/agent.sock, the agent's framing (src/protocol.ts).
///
/// Secret values never cross into the page: `get` is not reachable from JS, `reveal` draws natively, values typed by
/// the user come from a native editor, the passphrase from a native secure field.
@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "ls"
    static let bridgeVersion = 1
    static let daemonProtocol = 2
    nonisolated static let maxResponse = 16 * 1024 * 1024
    nonisolated static let relayTimeoutSeconds = 120

    /// Daemon requests the page may send as-is. The bridge sets `v` and `caller` and removes `auth`.
    static let pageDaemonTypes: Set<String> = [
        "status", "list", "resolve", "env_list", "grants_list", "grant_revoke", "lock",
        // writes: allowed, but any needs_unlock is answered by the native passphrase sheet, never by the page
        "rename", "remove", "env_upsert", "env_remove", "env_rename", "env_default", "scope_add", "scope_remove",
        "project_add", "project_remove", "project_rename", "copy_value",
    ]
    /// Response fields that may carry plaintext; a response that has one is withheld from the page.
    static let valueFields: Set<String> = ["value", "values", "plaintext", "passphrase"]

    /// Installed at document start in the page world, main frame only. Not subject to the page CSP.
    static let bootstrap = """
    (() => {
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ls;
      const queue = [];
      let sink = null;
      const bridge = Object.freeze({
        call: (msg) => handler.postMessage(msg),
        onPush: (fn) => { sink = fn; while (queue.length) fn(queue.shift()); return () => { if (sink === fn) sink = null; }; },
      });
      Object.defineProperty(window, 'lsBridge', { value: bridge, writable: false, configurable: false });
      Object.defineProperty(window, '__lsPush', {
        value: (m) => { if (sink) sink(m); else queue.push(m); return true; }, writable: false, configurable: false });
    })();
    """

    let socketPath: String
    var selection: [String: Any]?
    weak var webView: WKWebView?

    /// Native UI, replaced by canned answers in automated runs (they also render the native view to a PNG).
    var askPassphrase: (@MainActor (_ reason: String) async -> String?) = { _ in nil }
    var askValue: (@MainActor (_ name: String) async -> Data?) = { _ in nil }
    var presentReveal: (@MainActor (_ name: String, _ value: Data, _ anchor: NSRect?) async -> Int) = { _, _, _ in 0 }

    private(set) var refusals: [String] = []
    private(set) var withheld: [String] = []

    init(socketPath: String) {
        self.socketPath = socketPath
    }

    // MARK: JS -> native

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == AppSchemeHandler.scheme, origin.host == AppSchemeHandler.host,
              message.world == WKContentWorld.page
        else { return refuse(replyHandler, "bridge: only the app's main frame may call native") }
        guard let body = message.body as? [String: Any], (body["v"] as? Int) == Self.bridgeVersion,
              let op = body["op"] as? String
        else { return refuse(replyHandler, "bridge: expected {v: 1, op, ...}") }

        switch op {
        case "ready":
            replyHandler(["ok": true, "selection": (selection as Any?) ?? NSNull(), "pid": Int(getpid())], nil)
        case "daemon":
            guard let req = body["request"] as? [String: Any], let type = req["type"] as? String else {
                return refuse(replyHandler, "bridge: daemon needs request.type")
            }
            guard Self.pageDaemonTypes.contains(type) else {
                return refuse(replyHandler, "bridge: request type \(type) is not available to the page")
            }
            var clean = req
            clean.removeValue(forKey: "auth")
            Task { @MainActor in
                let r = await self.authorized(clean, reason: "change \(type)")
                self.deliver(r, replyHandler)
            }
        case "reveal":
            guard let target = Self.target(body) else { return refuse(replyHandler, "bridge: reveal needs project, env, name") }
            let anchor = Self.rect(body["anchor"])
            Task { @MainActor in
                let r = await self.authorized(["type": "get", "purpose": "reveal", "project": target.project,
                                               "env": target.env, "name": target.name], reason: "reveal \(target.name)")
                switch r {
                case .failure(let e): replyHandler(nil, e.message)
                case .success(let res):
                    guard res["type"] as? String == "value", let b64 = res["value"] as? String,
                          var value = Data(base64Encoded: b64)
                    else { return replyHandler(["ok": false, "reason": res["type"] as? String ?? "unknown"], nil) }
                    let seconds = await self.presentReveal(target.name, value, anchor)
                    value.resetBytes(in: 0..<value.count)
                    replyHandler(["ok": true, "shown": "native", "hidesInSeconds": seconds], nil)
                }
            }
        case "setValue":
            guard let target = Self.target(body) else { return refuse(replyHandler, "bridge: setValue needs project, env, name") }
            Task { @MainActor in
                guard var value = await self.askValue(target.name) else {
                    return replyHandler(["ok": false, "reason": "cancelled"], nil)
                }
                let b64 = value.base64EncodedString()
                value.resetBytes(in: 0..<value.count)
                let r = await self.authorized(["type": "set", "project": target.project, "env": target.env,
                                               "name": target.name, "kind": "value", "value": b64],
                                              reason: "set \(target.name)")
                self.deliver(r, replyHandler)
            }
        default:
            refuse(replyHandler, "bridge: unknown op")
        }
    }

    private func refuse(_ reply: @MainActor @Sendable (Any?, String?) -> Void, _ message: String) {
        refusals.append(message)
        reply(nil, message)
    }

    private func deliver(_ r: Result<[String: Any], BridgeFailure>, _ reply: @MainActor @Sendable (Any?, String?) -> Void) {
        switch r {
        case .failure(let e):
            reply(nil, e.message)
        case .success(let res):
            if let leak = res.keys.first(where: { Self.valueFields.contains($0) }) {
                withheld.append("\(res["type"] as? String ?? "?").\(leak)")
                reply(nil, "bridge: response withheld (it carried a value)")
                return
            }
            reply(["ok": true, "response": res], nil)
        }
    }

    private static func target(_ body: [String: Any]) -> (project: String, env: String, name: String)? {
        guard let p = body["project"] as? String, let e = body["env"] as? String, let n = body["name"] as? String,
              [p, e, n].allSatisfy({ !$0.isEmpty && $0.utf8.count <= 256 })
        else { return nil }
        return (p, e, n)
    }

    private static func rect(_ any: Any?) -> NSRect? {
        guard let d = any as? [String: Any], let x = d["x"] as? Double, let y = d["y"] as? Double,
              let w = d["width"] as? Double, let h = d["height"] as? Double else { return nil }
        return NSRect(x: x, y: y, width: w, height: h)
    }

    // MARK: native -> daemon

    struct BridgeFailure: Error { let message: String }

    /// The window's own caller context. The page never supplies it.
    func caller() -> [String: Any] {
        ["pid": Int(getpid()), "cwd": "/", "repo": NSNull(), "command": [String](), "tty": false, "gui": true,
         "client": "window"]
    }

    /// Sends one request; a needs_unlock answer is resolved with the native passphrase sheet and the request is sent
    /// once more with `auth`. The page sees neither the prompt's input nor the second request.
    func authorized(_ request: [String: Any], reason: String) async -> Result<[String: Any], BridgeFailure> {
        let first = await relay(request)
        guard case .success(let res) = first, res["type"] as? String == "needs_unlock" else { return first }
        guard let passphrase = await askPassphrase(reason) else { return .success(["type": "denied", "why": "cancelled"]) }
        var again = request
        again["auth"] = ["passphrase": passphrase]
        return await relay(again)
    }

    func relay(_ request: [String: Any]) async -> Result<[String: Any], BridgeFailure> {
        var req = request
        req["v"] = Self.daemonProtocol
        req["caller"] = caller()
        guard JSONSerialization.isValidJSONObject(req),
              var line = try? JSONSerialization.data(withJSONObject: req, options: [.withoutEscapingSlashes])
        else { return .failure(BridgeFailure(message: "bridge: request is not JSON")) }
        let path = socketPath
        let result: Result<Data, SocketError> = await withCheckedContinuation { cont in
            let payload = line
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    cont.resume(returning: .success(try UnixSocket.roundTrip(
                        path, line: payload, timeoutSeconds: Bridge.relayTimeoutSeconds, maxResponse: Bridge.maxResponse)))
                } catch let e as SocketError {
                    cont.resume(returning: .failure(e))
                } catch {
                    cont.resume(returning: .failure(SocketError(op: "relay", code: EIO)))
                }
            }
        }
        line.resetBytes(in: 0..<line.count)
        switch result {
        case .failure(let e):
            return .failure(BridgeFailure(message: e.isNotListening ? "daemon: not running" : "daemon: \(e)"))
        case .success(var data):
            defer { data.resetBytes(in: 0..<data.count) }
            guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return .failure(BridgeFailure(message: "daemon: unreadable response"))
            }
            return .success(obj)
        }
    }

    // MARK: native -> JS

    /// Delivers one message to the page's push handler (queued until React subscribes).
    @discardableResult
    func push(_ message: [String: Any]) async throws -> Any? {
        guard let webView else { return nil }
        return try await webView.callAsyncJavaScript("return window.__lsPush(msg)", arguments: ["msg": message],
                                                     in: nil, contentWorld: .page)
    }
}

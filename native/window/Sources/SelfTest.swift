import AppKit
import WebKit

/// A WKURLSchemeTask stand-in: drives the scheme handler directly to check its allow-list and headers.
@MainActor
final class ProbeTask: NSObject, @preconcurrency WKURLSchemeTask {
    let request: URLRequest
    private(set) var status = 0
    private(set) var headers: [String: String] = [:]
    private(set) var bytes = 0
    private(set) var finished = false

    init(_ url: String, method: String = "GET") {
        var r = URLRequest(url: URL(string: url)!)
        r.httpMethod = method
        request = r
    }
    func didReceive(_ response: URLResponse) {
        let h = response as? HTTPURLResponse
        status = h?.statusCode ?? 0
        for (k, v) in h?.allHeaderFields ?? [:] { headers["\(k)"] = "\(v)" }
    }
    func didReceive(_ data: Data) { bytes += data.count }
    func didFinish() { finished = true }
    func didFailWithError(_ error: any Error) { finished = true }
}

/// `selftest`: every automated check that needs the WebView, in one process, offscreen (activation policy .prohibited,
/// the window never ordered front), against test/fake-daemon.mjs on <home>/agent.sock. One JSON line per check:
/// {"check": "<label>.<name>", "ok": bool, "detail": {...}}.
@MainActor
final class SelfTest {
    let opts: Options
    let paths: HomePaths
    let delegate: AppDelegate
    let snaps: String?
    var ww: WebWindow!
    var bridge: Bridge!
    var link: AgentLink!
    var approval: Approval!
    let canned = CannedPresenter()
    var state = WindowState(lastProjectId: nil, agentCommand: [])
    var failures = 0
    var checks = 0

    // Must match test/fake-daemon.mjs. Stored values and credentials never enter the page; newly typed drafts may.
    static let api = "11111111-1111-4111-8111-111111111111"
    static let billing = "22222222-2222-4222-8222-222222222222"
    static let fakeValue = "postgres://app:FAKE-VALUE-7f3a9c@db.internal/api"
    static let fakeToken = "locket_FAKETOKENfaketokenFAKETOKENfaketokenFAKE0"
    static let passphrase = "correct horse battery staple (test)"
    static let newValue = "sk_test_FAKE-NEW-VALUE-51c2"
    static var secrets: [String] {
        [fakeValue, Data(fakeValue.utf8).base64EncodedString(), fakeToken, passphrase, newValue, Data(newValue.utf8).base64EncodedString(),
         "typed-into-the-page", "FAKE-VALUE", "FAKE-NEW-VALUE"]
    }

    init(opts: Options, paths: HomePaths, delegate: AppDelegate) {
        self.opts = opts
        self.paths = paths
        self.delegate = delegate
        snaps = opts.snapshots
    }

    func check(_ name: String, _ ok: Bool, _ detail: [String: Any] = [:]) {
        checks += 1
        if !ok { failures += 1 }
        Log.line(["check": "\(opts.label).\(name)", "ok": ok, "detail": detail])
    }

    func run() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 240) {
            Log.line(["check": "\(self.opts.label).watchdog", "ok": false, "detail": ["message": "selftest did not finish in 240 s"]])
            exit(2)
        }
        Task { @MainActor in await self.steps() }
    }

    // MARK: helpers

    func setMode(_ m: String) { try? (m + "\n").write(toFile: paths.home + "/fake-mode", atomically: true, encoding: .utf8) }

    func daemonLog() -> [[String: Any]] {
        guard let text = try? String(contentsOfFile: paths.home + "/fake-daemon.log", encoding: .utf8) else { return [] }
        return text.split(separator: "\n").compactMap { J.parse(Data($0.utf8)) }
    }

    func logged(_ type: String) -> [[String: Any]] { daemonLog().filter { $0["type"] as? String == type } }

    @discardableResult
    func js(_ s: String, _ args: [String: Any] = [:]) async -> Any? { try? await ww.js(s, args) }

    func call(_ c: Any) async -> [String: Any] {
        let r = await js("return JSON.stringify(await window.webkit.messageHandlers.locket.postMessage({...c, documentId: window.__locketBridge.documentId}))", ["c": c])
        return (r as? String).flatMap { J.parse(Data($0.utf8)) } ?? ["unparsed": Log.plain(r)]
    }

    func webContentPids() -> Set<Int> {
        var out = Set<Int>()
        for line in shell("/bin/ps", ["-A", "-o", "pid=,comm="]).split(separator: "\n") where line.contains("com.apple.WebKit.WebContent") {
            if let pid = Int(line.split(separator: " ", omittingEmptySubsequences: true).first ?? "") { out.insert(pid) }
        }
        return out
    }

    func leaks(_ s: String) -> [String] { Self.secrets.filter { s.contains($0) } }

    // MARK: steps

    func steps() async {
        setMode("normal")
        canned.snapshots = snaps
        let bundle = HomePaths.realPath(Bundle.main.bundleURL.path) ?? Bundle.main.bundleURL.path
        link = AgentLink(paths: paths, bundlePath: bundle, command: { [] })
        bridge = Bridge(link: link)
        bridge.recordReplies = true
        let before = webContentPids()
        ww = WebWindow(webRoot: opts.webRoot, bridge: bridge, inspectable: false)
        approval = Approval(link: link, presenter: canned, shield: ww.shield, live: false)
        bridge.presenter = canned
        bridge.approval = approval
        ww.onReload = { [unowned self] in self.bridge.pageReloading() }
        approval.push = { [unowned self] e in self.bridge.push(e) }
        link.onState = { [unowned self] up in self.bridge.push(["event": "agent", "state": up ? "up" : "down"]) }
        bridge.selection = { ["kind": "project", "projectId": SelfTest.api] }
        bridge.remember = { [unowned self] id in
            self.state.lastProjectId = id
            try? self.state.save(self.paths.windowState)
        }
        ww.webView.appearance = NSAppearance(named: .aqua)
        let t0 = Date()
        let loaded = await ww.load()
        let loadMs = Int(Date().timeIntervalSince(t0) * 1000)

        // ------------------------------------------------------------------------------------------------ host
        try? await Task.sleep(nanoseconds: 300_000_000)
        let mine = webContentPids().subtracting(before)
        check("host.webcontent", loaded && !mine.isEmpty && !ww.window.isVisible && NSApp.activationPolicy() == .prohibited, [
            "loaded": loaded, "loadMs": loadMs, "webContentPids": Array(mine), "windowVisible": ww.window.isVisible, "appActive": NSApp.isActive,
            "bundleId": Bundle.main.bundleIdentifier ?? NSNull(), "localizedName": NSRunningApplication.current.localizedName ?? NSNull(),
            "executable": Bundle.main.executablePath ?? NSNull(), "webRoot": opts.webRoot.path,
        ])

        // ------------------------------------------------------------------------------------------------ scheme
        var probes: [[String: Any]] = []
        var schemeOk = true
        let expect: [(String, String, Int)] = [
            ("locket://app/index.html", "GET", 200), ("locket://app/app.js", "GET", 200), ("locket://app/app.css", "GET", 200), ("locket://app/", "GET", 200),
            ("locket://app/other.txt", "GET", 404), ("locket://app/Info.plist", "GET", 404), ("locket://app/web/app.js", "GET", 404),
            ("locket://app/.hidden", "GET", 404), ("locket://app/app.js/", "GET", 404), ("locket://app/%2E%2E/Info.plist", "GET", 404),
            ("locket://app/../../Info.plist", "GET", 404), ("locket://app/index.html", "POST", 403), ("locket://evil/app.js", "GET", 403),
            ("locket://app:8080/app.js", "GET", 403), ("locket://u@app/app.js", "GET", 403), ("https://app/app.js", "GET", 403),
        ]
        for (u, m, want) in expect {
            let t = ProbeTask(u, method: m)
            ww.scheme.webView(ww.webView, start: t)
            let headersOk = want != 200 || (t.headers["Content-Security-Policy"] == AppSchemeHandler.csp && t.headers["Cache-Control"] == "no-store" && t.bytes > 0)
            let ok = t.status == want && t.finished && headersOk
            schemeOk = schemeOk && ok
            probes.append(["url": u, "method": m, "status": t.status, "ok": ok])
        }
        let loc = await js("return { href: location.href, origin: location.origin, secure: window.isSecureContext }") as? [String: Any]
        let idx = ProbeTask("locket://app/index.html")
        ww.scheme.webView(ww.webView, start: idx)
        check("load.scheme", schemeOk && (loc?["href"] as? String) == "locket://app/index.html" && (loc?["secure"] as? Bool) == true, [
            "location": Log.plain(loc), "probes": probes, "served": ww.scheme.served,
        ])
        check("load.csp-and-no-store-headers", idx.headers["Content-Security-Policy"] == AppSchemeHandler.csp && idx.headers["Cache-Control"] == "no-store", [
            "Content-Security-Policy": idx.headers["Content-Security-Policy"] ?? NSNull(), "Cache-Control": idx.headers["Cache-Control"] ?? NSNull(),
        ])

        // Modified page bytes are refused at delivery, even if an attacker restores the bundle before asking for
        // authentication. Only copied files inside this test home are changed; the signed app stays untouched.
        let alteredRoot = URL(fileURLWithPath: paths.home).appendingPathComponent("altered-web")
        try? FileManager.default.createDirectory(at: alteredRoot, withIntermediateDirectories: true)
        var resourceChecks: [[String: Any]] = []
        for name in ["index.html", "app.js", "app.css"] {
            let original = (try? Data(contentsOf: opts.webRoot.appendingPathComponent(name))) ?? Data()
            let target = alteredRoot.appendingPathComponent(name)
            try? (original + Data("\n/* modified */".utf8)).write(to: target)
            let handler = AppSchemeHandler(root: alteredRoot)
            let bad = ProbeTask("locket://app/\(name)")
            handler.webView(ww.webView, start: bad)
            try? original.write(to: target)
            let restored = ProbeTask("locket://app/\(name)")
            handler.webView(ww.webView, start: restored)
            resourceChecks.append(["file": name, "modified": bad.status, "restored": restored.status, "modifiedBytes": bad.bytes])
        }
        check("load.exact-served-bytes-match-executable-pins", resourceChecks.allSatisfy {
            $0["modified"] as? Int == 403 && $0["modifiedBytes"] as? Int == 0 && $0["restored"] as? Int == 200
        }, ["resources": resourceChecks])

        // ------------------------------------------------------------------------------------------------ bridge
        let st = await call(["call": "request", "body": ["type": "status", "v": 1, "caller": ["pid": 1, "cwd": "/spoofed-by-page", "client": "cli"],
                                                          "auth": ["passphrase": "typed-into-the-page"], "grant": ["type": "until-lock"], "value": "eA=="]])
        let lastStatus = logged("status").last ?? [:]
        let c = lastStatus["caller"] as? [String: Any] ?? [:]
        check("bridge.caller-is-native", (st["ok"] as? Bool) == true && J.int(lastStatus["v"]) == 2 && J.int(c["pid"]) == Int(getpid())
              && c["cwd"] as? String == "/" && c["client"] as? String == "window" && J.bool(c["gui"]) == true && J.bool(c["tty"]) == false
              && c["repo"] is NSNull && (c["command"] as? [Any])?.isEmpty == true
              && lastStatus["auth"] == nil && lastStatus["grant"] == nil && lastStatus["value"] == nil, ["whatTheAgentReceived": lastStatus])

        let countsBefore = daemonLog().count
        let bad: [Any] = [
            ["call": "request", "body": ["type": "get", "project": ["id": Self.api], "env": "prod", "name": "PSQL_URL", "purpose": "reveal"]],
            ["call": "request", "body": ["type": "export", "project": ["id": Self.api], "env": "prod"]],
            ["call": "request", "body": ["type": "set", "project": ["id": Self.api], "env": "prod", "name": "X", "value": "eA=="]],
            ["call": "request", "body": ["type": "setup", "passphrase": "typed-into-the-page"]],
            ["call": "request", "body": ["type": "run", "project": ["id": Self.api], "env": "prod"]],
            ["call": "request", "body": ["type": "token_request", "env": "prod", "names": ["A"], "duration": ["type": "session"]]],
            ["call": "request", "body": ["type": "migrate", "dryRun": false]],
            ["call": "request", "body": ["type": "passphrase_change", "current": "a", "next": "b"]],
            ["call": "request", "body": ["type": "protector_remove", "kind": "se", "current": "a"]],
            ["call": "request", "body": ["type": "import", "entries": []]],
            ["call": "request", "body": ["type": "settings_update", "settings": ["agent_executables": []]]],
            ["call": "request", "body": ["type": "shutdown"]],
            ["call": "request", "body": ["type": "remove", "project": ["name": "api"], "env": "prod", "name": "X"]],
            ["call": "request", "body": ["type": "remove", "env": "prod", "name": "X"]],
            ["call": "request", "body": ["type": "rename", "project": ["id": Self.api], "from": "A", "to": "B"]],
            ["call": "request", "body": ["type": "env_add", "create": ["project": true], "name": "x"]],
            ["call": "request", "body": ["type": "project_add", "name": "x"]],
            ["call": "request", "body": ["type": "project_add", "name": "x", "scopes": [["kind": "any"]]]],
            ["call": "request", "body": ["type": "project_add", "name": "x", "scopes": [["kind": "path", "dir": "/tmp/project"]]]],
            ["call": "request", "body": ["type": "project_add", "name": "x", "scopes": [["kind": "glob", "pattern": "/tmp/*"]]]],
            ["call": "request", "body": ["type": "project_add", "name": "x", "scopes": [["kind": "repo", "identity": "github.com/acme/one"], ["kind": "repo", "identity": "github.com/acme/two"]]]],
            ["call": "request", "body": ["type": "scope_add", "project": ["id": Self.api], "rule": ["kind": "repo", "identity": "github.com/acme/other"]]],
            ["call": "request", "body": ["type": "scope_remove", "project": ["id": Self.api], "rule": ["kind": "repo", "identity": "github.com/acme/api"]]],
            ["call": "request", "body": ["type": "env_add", "name": "dev", "create": ["project": ["name": "x", "scopes": [["kind": "path", "dir": "/tmp/project"]]]]]],
            ["call": "request", "body": ["type": "describe_dir", "dir": "relative/dir"]],
            ["call": "request", "body": ["type": "update_entry", "project": ["id": Self.api], "env": "prod", "name": String(repeating: "N", count: 300)]],
            ["call": "request", "body": ["type": "project_remove", "project": ["id": Self.api], "deleteEntries": 1]],
            ["call": "request"], ["call": "nope"], [String: Any](), "a string", NSNull(), 42,
            ["call": "reveal", "projectId": "../x", "env": "prod", "name": "A"],
            ["call": "reveal", "projectId": Self.api, "env": "prod", "name": ""],
            ["call": "copy", "projectId": Self.api, "env": "", "name": "A"],
            ["call": "set_value", "project": ["id": Self.api], "env": "prod", "name": "X", "kind": "secret", "replace": false],
            ["call": "set_value", "project": ["create": ["name": "x", "scopes": [Any]()]], "env": "prod", "name": "X", "kind": "value", "replace": false],
            ["call": "set_value", "project": ["create": ["name": "x", "scopes": [["kind": "any"]]]], "env": "prod", "name": "X", "kind": "value", "replace": false],
            ["call": "set_value", "project": ["create": ["name": "x", "scopes": [["kind": "repo", "identity": "github.com/acme/one"], ["kind": "repo", "identity": "github.com/acme/two"]]]], "env": "prod", "name": "X", "kind": "value", "replace": false],
            ["call": "set_value", "project": ["id": Self.api], "env": "prod", "name": "X", "kind": "value", "replace": "no"],
            ["call": "remember_selection", "projectId": "a b"],
        ]
        var outs: [String] = []
        var allRefused = true
        for b in bad {
            let r = await call(b)
            let code = (r["error"] as? [String: Any])?["code"] as? String
            allRefused = allRefused && (r["ok"] as? Bool) == false && code == "invalid_request"
            outs.append(code ?? Log.json(r))
        }
        let reached = daemonLog().dropFirst(countsBefore).compactMap { $0["type"] as? String }
        check("bridge.refuses", allRefused && reached.isEmpty, ["replies": outs, "requestTypesThatReachedTheAgent": reached, "refusals": bridge.refusals.count])

        // Response filter: misbehaving answers never reach the page.
        let f1 = await call(["call": "request", "body": ["type": "rename", "project": ["id": Self.api], "env": "prod", "from": "PSQL_URL", "to": "LEAK_VALUE"]])
        let f2 = await call(["call": "request", "body": ["type": "update_entry", "project": ["id": Self.api], "env": "prod", "name": "PSQL_URL", "notes": "LEAK_VALUE"]])
        let f3 = await call(["call": "request", "body": ["type": "env_update", "project": ["id": Self.api], "name": "leak", "inject_as": NSNull()]])
        let f4 = await call(["call": "request", "body": ["type": "env_rename", "project": ["id": Self.api], "from": "leak-entries", "to": "x"]])
        setMode("leak")
        let f5 = await call(["call": "request", "body": ["type": "grants_list"]])
        setMode("normal")
        let filtered = [f1, f2, f3, f4, f5].allSatisfy { ($0["ok"] as? Bool) == false && (($0["error"] as? [String: Any])?["code"] as? String) == "internal" }
        let fJson = Log.json([f1, f2, f3, f4, f5])
        check("bridge.response-filter", filtered && leaks(fJson).isEmpty && bridge.dropped == ["value", "project", "run", "project", "grants"], [
            "droppedTypes": bridge.dropped, "pageGot": [f1, f2, f3, f4, f5].map { ($0["error"] as? [String: Any])?["message"] ?? NSNull() },
        ])

        // ------------------------------------------------------------------------------------------------ one app authentication, then user-entered value writes
        let sessionEventsBefore = bridge.pushes.filter { $0.contains("window_session") }.count
        let sessionStatus = await call(["call": "window_session", "action": "status", "auth": ["passphrase": "typed-into-the-page"]])
        let sessionReads = logged("window_session_status")
        check("session.status-metadata-only-no-event", J.bool((sessionStatus["session"] as? [String: Any])?["unlocked"]) == true
              && sessionReads.last?["auth"] == nil && bridge.pushes.filter { $0.contains("window_session") }.count == sessionEventsBefore,
              ["reply": sessionStatus, "requests": sessionReads.count])

        canned.passphrases = [Self.passphrase]
        canned.duration = "15 minutes"
        let valueAsksBefore = canned.asks.count
        let valueYieldsBefore = approval.yields
        let setsBefore = logged("set").count
        let s1 = await call(["call": "set_value", "project": ["id": Self.api], "env": "prod", "name": "NEW_TOKEN", "kind": "value", "replace": false,
                             "notes": "added by the selftest", "value": Self.newValue])
        let sets = Array(logged("set").dropFirst(setsBefore))
        let second = sets.last ?? [:]
        let sentValue = (second["value"] as? String).flatMap { Data(base64Encoded: $0) }.map { String(decoding: $0, as: UTF8.self) }
        check("set_value.session-write-without-approval", (s1["response"] as? [String: Any])?["type"] as? String == "project" && sets.count == 1
              && second["auth"] == nil && second["grant"] == nil && canned.asks.count == valueAsksBefore && approval.yields == valueYieldsBefore
              && sentValue == Self.newValue
              && (second["project"] as? [String: Any])?["id"] as? String == Self.api && second["env"] as? String == "prod"
              && second["notes"] as? String == "added by the selftest" && leaks(Log.json(s1)).isEmpty, [
            "replyToPage": Log.plain(s1["response"].map { ($0 as? [String: Any])?["type"] ?? NSNull() }), "setsSent": sets.count,
            "carriedAuth": second["auth"] != nil, "approvalYields": approval.yields - valueYieldsBefore,
            "valueRoundTripsExactly": sentValue == Self.newValue,
        ])

        canned.passphrases = ["wrong passphrase", Self.passphrase]
        let asksBefore = canned.asks.count
        let s2 = await call(["call": "window_session", "action": "unlock", "auth": ["passphrase": "typed-into-the-page"]])
        let asks = Array(canned.asks.dropFirst(asksBefore))
        let unlocks = logged("window_session").suffix(3)
        check("session.native-passphrase-retry-no-grants", J.bool((s2["session"] as? [String: Any])?["unlocked"]) == true
              && asks.count == 2 && !asks[0].wrong && asks[1].wrong && asks[1].attemptsLeft == 2 && asks.allSatisfy { !$0.canGrant }
              && unlocks.first?["auth"] == nil && unlocks.allSatisfy { $0["grant"] == nil }
              && (unlocks.last?["auth"] as? [String: Any])?["passphrase"] as? String == Self.passphrase, [
            "asks": asks.map { ["wrong": $0.wrong, "attemptsLeft": $0.attemptsLeft] }, "unlocksSent": unlocks.count,
        ])

        canned.passphrases = [nil]
        let n0 = logged("window_session").count
        let s3 = await call(["call": "window_session", "action": "unlock"])
        check("session.cancelled-passphrase", (s3["cancelled"] as? Bool) == true && logged("window_session").count == n0 + 1, ["reply": s3])

        bridge.endWindowSession()
        try? await Task.sleep(nanoseconds: 150_000_000)
        let lockedStatus = await call(["call": "window_session", "action": "status"])
        let lockedSetsBefore = logged("set").count
        let lockedAsksBefore = canned.asks.count
        let deniedWrite = await call(["call": "set_value", "project": ["id": Self.api], "env": "prod", "name": "THIRD", "kind": "value", "replace": false, "value": Self.newValue])
        check("session.native-lock-revokes-and-blocks-writes", J.bool((lockedStatus["session"] as? [String: Any])?["unlocked"]) == false
              && logged("window_session_end").count == 1 && logged("set").count == lockedSetsBefore && canned.asks.count == lockedAsksBefore
              && (deniedWrite["error"] as? [String: Any])?["code"] as? String == "denied", ["status": lockedStatus, "write": deniedWrite])
        canned.passphrases = [Self.passphrase]
        _ = await call(["call": "window_session", "action": "unlock"])

        let invalidSetsBefore = logged("set").count
        let baseValueCall: [String: Any] = ["call": "set_value", "project": ["id": Self.api], "env": "prod", "name": "FOURTH", "kind": "value", "replace": false]
        let invalidValues: [Any] = ["", NSNull(), 42, String(repeating: "é", count: 524_289)]
        var invalidValuesRefused = true
        for invalid in invalidValues {
            var body = baseValueCall; body["value"] = invalid
            let reply = await call(body)
            invalidValuesRefused = invalidValuesRefused && J.bool(reply["ok"]) == false
                && (reply["error"] as? [String: Any])?["code"] as? String == "invalid_request"
        }
        check("set_value.validates-text-before-write", invalidValuesRefused && logged("set").count == invalidSetsBefore,
              ["emptyWrongTypeAndMultibyteOversizeRefused": invalidValuesRefused, "writes": logged("set").count - invalidSetsBefore])
        canned.passphrases = [Self.passphrase]
        canned.duration = "15 minutes"

        let n2 = logged("set").count
        let exactDraft = "  alpha\nbeta\t  "
        let s5 = await call(["call": "set_value", "project": ["create": ["name": "newthing", "scopes": [["kind": "repo", "identity": "github.com/acme/newthing"]]]],
                             "env": "staging", "createEnv": true, "name": "FIRST_SECRET", "kind": "value", "replace": false, "value": exactDraft])
        let draftSets = Array(logged("set").dropFirst(n2))
        let create = draftSets.last?["create"] as? [String: Any]
        let draftBytes = (draftSets.last?["value"] as? String).flatMap { Data(base64Encoded: $0) }
        check("set_value.draft-project-and-env-session-write", (s5["response"] as? [String: Any])?["type"] as? String == "project" && draftSets.count == 1
              && draftSets.allSatisfy { $0["project"] == nil } && (create?["project"] as? [String: Any])?["name"] as? String == "newthing"
              && J.bool(create?["env"]) == true && draftSets.allSatisfy { $0["auth"] == nil && $0["grant"] == nil }
              && draftBytes == Data(exactDraft.utf8), [
            "setsSent": draftSets.count, "create": Log.plain(create), "whitespacePreserved": draftBytes == Data(exactDraft.utf8),
        ])

        await importChecks()
        await editChecks()

        // ------------------------------------------------------------------------------------------------ reveal, copy
        let nameBoard = NSPasteboard.withUniqueName()
        let previousNameBoard = bridge.namePasteboard
        bridge.namePasteboard = nameBoard
        let generalBeforeNameCopy = NSPasteboard.general.changeCount
        let readsBeforeNameCopy = logged("get").count
        let copiedName = await call(["call": "copy_name", "name": "PSQL_URL"])
        check("copy_name.native-pasteboard", J.bool(copiedName["ok"]) == true && nameBoard.string(forType: .string) == "PSQL_URL"
              && logged("get").count == readsBeforeNameCopy && NSPasteboard.general.changeCount == generalBeforeNameCopy)
        var invalidNamesRefused = true
        for invalid in ["", "NOT A NAME", "API_KEY\n", "API_KEY=value", String(repeating: "A", count: Validate.maxName + 1)] {
            let reply = await call(["call": "copy_name", "name": invalid])
            invalidNamesRefused = invalidNamesRefused && J.bool(reply["ok"]) == false
        }
        check("copy_name.rejects-invalid-names", invalidNamesRefused && nameBoard.string(forType: .string) == "PSQL_URL")
        bridge.namePasteboard = previousNameBoard
        nameBoard.releaseGlobally()
        await revealChecks()

        await cancellationChecks()

        let replyLeaks = bridge.replies.flatMap(leaks)
        let pushLeaks = bridge.pushes.flatMap(leaks)
        check("bridge.redacts-recorded-replies-and-events", replyLeaks.isEmpty && pushLeaks.isEmpty && !bridge.replies.isEmpty, [
            "repliesScanned": bridge.replies.count, "pushesScanned": bridge.pushes.count, "replyLeaks": replyLeaks, "pushLeaks": pushLeaks,
            "searchedFor": ["the fake value and its base64", "the fake token", "the canned passphrase", "the submitted draft and its base64", "what the page typed as auth"],
        ])

        // ------------------------------------------------------------------------------------------------ CSP enforced
        let csp = await js("""
            const v = [];
            document.addEventListener('securitypolicyviolation', e => v.push(e.effectiveDirective + ' ' + e.blockedURI));
            let fetchBlocked = false;
            try { await fetch('https://example.invalid/x'); } catch (e) { fetchBlocked = true; }
            let fetchOwnBlocked = false;
            try { await fetch('locket://app/app.css'); } catch (e) { fetchOwnBlocked = true; }
            await new Promise(r => { const i = new Image(); i.onerror = r; i.onload = r; i.src = 'https://example.invalid/i.png'; setTimeout(r, 1500); });
            const s = document.createElement('script'); s.textContent = 'window.__injected = 1'; document.head.appendChild(s);
            const s2 = document.createElement('script'); s2.src = 'https://example.invalid/x.js'; document.head.appendChild(s2);
            const st = document.createElement('style'); st.textContent = 'body { --injected: 1 }'; document.head.appendChild(st);
            let evalBlocked = false; try { eval('1'); } catch (e) { evalBlocked = true; }
            let fnBlocked = false; try { new Function('return 1')(); } catch (e) { fnBlocked = true; }
            let wsBlocked = false; try { new WebSocket('wss://example.invalid/'); } catch (e) { wsBlocked = true; }
            const f = document.createElement('iframe'); f.src = 'locket://app/index.html'; document.body.appendChild(f);
            await new Promise(r => setTimeout(r, 500));
            let frameLoaded = false; try { frameLoaded = !!(f.contentDocument && f.contentDocument.body && f.contentDocument.body.childElementCount); } catch (e) {}
            f.remove();
            const styleApplied = getComputedStyle(document.body).getPropertyValue('--injected').trim() === '1';
            return { violations: v, fetchBlocked, fetchOwnBlocked, injected: !!window.__injected, evalBlocked, fnBlocked, wsBlocked, frameLoaded, styleApplied };
            """) as? [String: Any]
        let viol = (csp?["violations"] as? [String]) ?? []
        check("load.csp-enforced", (csp?["fetchBlocked"] as? Bool) == true && (csp?["fetchOwnBlocked"] as? Bool) == true && (csp?["injected"] as? Bool) == false
              && (csp?["evalBlocked"] as? Bool) == true && (csp?["fnBlocked"] as? Bool) == true && (csp?["frameLoaded"] as? Bool) == false
              && (csp?["styleApplied"] as? Bool) == false && viol.contains { $0.hasPrefix("connect-src") } && viol.contains { $0.hasPrefix("img-src") },
              ["result": Log.plain(csp), "policy": AppSchemeHandler.csp])

        // ------------------------------------------------------------------------------------------------ navigation locked to locket://app
        let nav = await js("""
            const popup = window.open('https://example.invalid/popup');
            location.href = 'https://example.invalid/away';
            await new Promise(r => setTimeout(r, 300));
            location.href = 'file:///etc/hosts';
            await new Promise(r => setTimeout(r, 300));
            location.href = 'data:text/html,<h1>x</h1>';
            await new Promise(r => setTimeout(r, 300));
            const a = document.createElement('a'); a.href = 'https://example.invalid/link'; a.target = '_blank'; document.body.appendChild(a); a.click(); a.remove();
            await new Promise(r => setTimeout(r, 300));
            alert('x'); const c = confirm('y'); const p = prompt('z');
            return { popup: popup === null ? null : 'window', href: location.href, confirm: c, prompt: p };
            """) as? [String: Any]
        let blocked = ww.blockedNavigations
        check("load.navigation-restricted", (nav?["href"] as? String) == "locket://app/index.html" && (nav?["popup"] is NSNull)
              && blocked.contains { $0.hasPrefix("https://example.invalid/away") } && blocked.contains { $0.hasPrefix("data:") }
              && blocked.contains { $0.hasPrefix("https://example.invalid/link") } && ww.blockedPopups.count >= 1 && ww.blockedDialogs == 3
              && (nav?["confirm"] as? Bool) == false && nav?["prompt"] is NSNull, [
            "page": Log.plain(nav), "blockedByPolicyDelegate": blocked, "blockedPopups": ww.blockedPopups, "blockedDialogs": ww.blockedDialogs,
        ])

        // ------------------------------------------------------------------------------------------------ hardening
        var inspectable: Any = NSNull()
        if #available(macOS 13.3, *) { inspectable = ww.webView.isInspectable }
        let probeMenu = NSMenu()
        ["Copy", "Look Up “PSQL_URL”", "Services", "Inspect Element", "Reload"].forEach { probeMenu.addItem(withTitle: $0, action: nil, keyEquivalent: "") }
        HardenedWebView.strip(probeMenu)
        let menus = MainMenu.describe(NSApp.mainMenu)
        func hasItem(_ key: String, _ action: String) -> Bool { menus.contains { $0["key"] == key && $0["action"] == action } }
        let prefs = ww.webView.configuration.preferences
        let hard: [String: Any] = [
            "isInspectable": inspectable,
            "dataStorePersistent": ww.webView.configuration.websiteDataStore.isPersistent,
            "registeredDraggedTypes": ww.webView.registeredDraggedTypes.map(\.rawValue),
            "contextMenuItemsAfterStrip": probeMenu.items.count,
            "windowRestorable": ww.window.isRestorable,
            "windowSharingNone": ww.window.sharingType == .none,
            "jsOpensWindows": prefs.javaScriptCanOpenWindowsAutomatically,
            "safeBrowsing": prefs.isFraudulentWebsiteWarningEnabled,
            "linkPreview": ww.webView.allowsLinkPreview,
            "NSQuitAlwaysKeepsWindows": UserDefaults.standard.bool(forKey: "NSQuitAlwaysKeepsWindows"),
            "ApplePersistenceIgnoreState": UserDefaults.standard.bool(forKey: "ApplePersistenceIgnoreState"),
            "menu": ["quit⌘Q": hasItem("q", "terminate:"), "close⌘W": hasItem("w", "performClose:"), "copy⌘C": hasItem("c", "copy:"),
                     "paste⌘V": hasItem("v", "paste:"), "selectAll⌘A": hasItem("a", "selectAll:")],
        ]
        check("hardening", (inspectable as? Bool) == false && !ww.webView.configuration.websiteDataStore.isPersistent
              && ww.webView.registeredDraggedTypes.isEmpty && probeMenu.items.isEmpty && !ww.window.isRestorable && ww.window.sharingType == .none
              && !prefs.javaScriptCanOpenWindowsAutomatically && !prefs.isFraudulentWebsiteWarningEnabled && !ww.webView.allowsLinkPreview
              && !UserDefaults.standard.bool(forKey: "NSQuitAlwaysKeepsWindows")
              && UserDefaults.standard.bool(forKey: "ApplePersistenceIgnoreState")
              && hasItem("q", "terminate:") && hasItem("w", "performClose:") && hasItem("c", "copy:") && hasItem("v", "paste:") && hasItem("a", "selectAll:"), hard)

        // No network port: the window process holds no TCP/UDP socket.
        let me = Int(getpid())
        let inet = shell("/usr/sbin/lsof", ["-nP", "-a", "-p", "\(me)", "-i"])
        check("load.no-network-port", inet.isEmpty, ["lsof -i (window process)": inet.isEmpty ? "none" : inet])

        // ------------------------------------------------------------------------------------------------ Cmd-W quits
        ww.onClose = nil
        delegate.willTerminate = { [unowned self] in
            check("lifecycle.close-window-quits", true, ["via": "window.close() -> windowWillClose -> NSApp.terminate -> applicationWillTerminate"])
            Log.line(["summary": ["label": opts.label, "checks": checks, "failures": failures]])
            exit(failures == 0 ? 0 : 1)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [unowned self] in
            check("lifecycle.close-window-quits", false, ["message": "still running 3 s after the window closed"])
            Log.line(["summary": ["label": opts.label, "checks": checks, "failures": failures]])
            exit(1)
        }
        ww.window.close()
    }
}

func shell(_ path: String, _ args: [String]) -> String {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return "" }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
}

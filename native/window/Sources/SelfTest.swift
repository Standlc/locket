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
/// {"check": "<label>.<name>", "ok": bool, "detail": {...}}. Snapshots of the main views and of every native sheet.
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
    static let fakeToken = "lst_FAKETOKENfaketokenFAKETOKENfaketokenFAKE0"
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

    /// The page polls only while visible (an offscreen window is hidden): `agent: up` makes it refresh now.
    func nudge() { bridge.push(["event": "agent", "state": "up"]) }

    func daemonLog() -> [[String: Any]] {
        guard let text = try? String(contentsOfFile: paths.home + "/fake-daemon.log", encoding: .utf8) else { return [] }
        return text.split(separator: "\n").compactMap { J.parse(Data($0.utf8)) }
    }

    func logged(_ type: String) -> [[String: Any]] { daemonLog().filter { $0["type"] as? String == type } }

    func copyEvents() -> [[String: Any]] {
        bridge.pushes.compactMap { J.parse(Data($0.utf8)) }.filter { $0["event"] as? String == "copy_result" }
    }

    func waitForCopy(after count: Int) async -> [String: Any] {
        for _ in 0..<60 {
            if copyEvents().count > count { return copyEvents().last ?? [:] }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return [:]
    }

    @discardableResult
    func js(_ s: String, _ args: [String: Any] = [:]) async -> Any? { try? await ww.js(s, args) }

    func call(_ c: Any) async -> [String: Any] {
        let r = await js("return JSON.stringify(await window.webkit.messageHandlers.secrets.postMessage({...c, documentId: window.__secretsBridge.documentId}))", ["c": c])
        return (r as? String).flatMap { J.parse(Data($0.utf8)) } ?? ["unparsed": Log.plain(r)]
    }

    func click(_ selector: String) async -> Bool {
        (await js("const el = document.querySelector(s); if (!el) return false; el.click(); return true", ["s": selector]) as? Bool) ?? false
    }

    func type(_ selector: String, _ value: String) async -> Bool {
        (await js("""
            const el = document.querySelector(s); if (!el) return false;
            const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value'); d.set.call(el, v);
            el.dispatchEvent(new Event('input', { bubbles: true })); return true
            """, ["s": selector, "v": value]) as? Bool) ?? false
    }

    func text(_ selector: String) async -> String? { await js("return document.querySelector(s)?.textContent ?? null", ["s": selector]) as? String }

    func html() async -> String { (await js("return document.documentElement.outerHTML") as? String) ?? "" }

    func snapshot(_ name: String, dark: Bool? = nil) async -> Any {
        guard let dir = snaps else { return NSNull() }
        if let dark { ww.webView.appearance = NSAppearance(named: dark ? .darkAqua : .aqua) }
        if let dark { _ = await ww.waitFor("matchMedia('(prefers-color-scheme: dark)').matches === d", ["d": dark]) }
        try? await Task.sleep(nanoseconds: 350_000_000)
        guard let (w, h) = try? await ww.snapshot(to: "\(dir)/\(name).png") else { return NSNull() }
        return ["file": "\(name).png", "width": w, "height": h]
    }

    func both(_ name: String) async -> [Any] {
        let l = await snapshot("\(name)-light", dark: false)
        let d = await snapshot("\(name)-dark", dark: true)
        ww.webView.appearance = NSAppearance(named: .aqua)
        return [l, d]
    }

    func webContentPids() -> Set<Int> {
        var out = Set<Int>()
        for line in shell("/bin/ps", ["-A", "-o", "pid=,comm="]).split(separator: "\n") where line.contains("com.apple.WebKit.WebContent") {
            if let pid = Int(line.split(separator: " ", omittingEmptySubsequences: true).first ?? "") { out.insert(pid) }
        }
        return out
    }

    func leaks(_ s: String) -> [String] { Self.secrets.filter { s.contains($0) } }

    /// Use AppKit's real hit testing: DOM clicks cannot detect a native overlay stealing a control's clicks.
    func checkWindowChrome(_ name: String) {
        guard let content = ww.window.contentView, let frame = content.superview else {
            check(name, false, ["reason": "missing window frame"])
            return
        }
        frame.layoutSubtreeIfNeeded()
        func hit(_ view: NSView, _ point: NSPoint) -> NSView? {
            frame.hitTest(view.convert(point, to: frame.superview))
        }
        let drag = hit(content, NSPoint(x: content.bounds.midX, y: content.bounds.maxY - 12))
        let page = hit(content, NSPoint(x: content.bounds.maxX - 60, y: content.bounds.maxY - 36))
        let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        let controls = buttons.map { type -> Bool in
            guard let button = ww.window.standardWindowButton(type), !button.isHidden,
                  let target = hit(button, NSPoint(x: button.bounds.midX, y: button.bounds.midY)) else { return false }
            return target === button || target.isDescendant(of: button)
        }
        let pageReceivesClicks = page === ww.webView || page?.isDescendant(of: ww.webView) == true
        check(name, drag is WindowDragRegion && pageReceivesClicks && controls.allSatisfy { $0 }, [
            "dragTarget": drag.map { String(describing: Swift.type(of: $0)) } ?? "none",
            "pageReceivesClicks": pageReceivesClicks, "controlsReceiveClicks": controls,
            "contentHeight": content.bounds.height, "frameHeight": frame.bounds.height,
        ])
    }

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
            ("lsw://app/index.html", "GET", 200), ("lsw://app/app.js", "GET", 200), ("lsw://app/app.css", "GET", 200), ("lsw://app/", "GET", 200),
            ("lsw://app/other.txt", "GET", 404), ("lsw://app/Info.plist", "GET", 404), ("lsw://app/web/app.js", "GET", 404),
            ("lsw://app/.hidden", "GET", 404), ("lsw://app/app.js/", "GET", 404), ("lsw://app/%2E%2E/Info.plist", "GET", 404),
            ("lsw://app/../../Info.plist", "GET", 404), ("lsw://app/index.html", "POST", 403), ("lsw://evil/app.js", "GET", 403),
            ("lsw://app:8080/app.js", "GET", 403), ("lsw://u@app/app.js", "GET", 403), ("https://app/app.js", "GET", 403),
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
        let idx = ProbeTask("lsw://app/index.html")
        ww.scheme.webView(ww.webView, start: idx)
        check("load.scheme", schemeOk && (loc?["href"] as? String) == "lsw://app/index.html" && (loc?["secure"] as? Bool) == true, [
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
            let bad = ProbeTask("lsw://app/\(name)")
            handler.webView(ww.webView, start: bad)
            try? original.write(to: target)
            let restored = ProbeTask("lsw://app/\(name)")
            handler.webView(ww.webView, start: restored)
            resourceChecks.append(["file": name, "modified": bad.status, "restored": restored.status, "modifiedBytes": bad.bytes])
        }
        check("load.exact-served-bytes-match-executable-pins", resourceChecks.allSatisfy {
            $0["modified"] as? Int == 403 && $0["modifiedBytes"] as? Int == 0 && $0["restored"] as? Int == 200
        }, ["resources": resourceChecks])

        // ------------------------------------------------------------------------------------------------ React
        let rendered = await ww.waitFor("document.querySelector('[data-testid=project-name]')?.textContent === 'api'", timeout: 8)
        let page = await js("""
            return { react: document.body.dataset.react ?? null,
                     projects: [...document.querySelectorAll('.side [data-project]')].map(b => b.dataset.project),
                     header: document.querySelector('[data-testid=project-name]')?.textContent ?? null,
                     entries: [...document.querySelectorAll('[data-entry]')].map(e => e.dataset.entry),
                     sessions: document.querySelector('[data-testid=sessions-entry] .project-name')?.textContent ?? null,
                     sessionCount: document.querySelector('[data-testid=sessions-entry] .project-count')?.textContent ?? null }
            """) as? [String: Any]
        let shots = await both("window-project")
        checkWindowChrome("window.drag-region-and-native-controls")
        check("react.render", rendered && (page?["react"] as? String) == "19.2.9" && (page?["projects"] as? [String]) == ["api", "billing", "global", "web-console"]
              && (page?["sessions"] as? String) == "Sessions" && page?["sessionCount"] as? String == "2",
              ["page": Log.plain(page), "snapshots": shots])
        let valueButtons = await js("""
            const buttons = [...document.querySelectorAll('[data-entry] [data-copy]')];
            return { count: buttons.length,
                     actionable: buttons.every(b => b.tagName === 'BUTTON' && b.getAttribute('aria-label') === 'Copy ' + b.dataset.copy),
                     resting: buttons.every(b => {
                       const mask = b.querySelector('.entry-copy-mask');
                       const icon = b.querySelector('.entry-copy-icon');
                       return mask?.textContent === '••••••••' && !!icon?.querySelector('.lucide-copy')
                         && !b.querySelector('.entry-copy-label') && mask.getAttribute('aria-hidden') === 'true'
                         && Number(getComputedStyle(mask).opacity) > 0 && Number(getComputedStyle(icon).opacity) === 0;
                     }) };
            """) as? [String: Any]
        check("react.secret-value-is-copy-action", (J.int(valueButtons?["count"]) ?? 0) > 0
              && J.bool(valueButtons?["actionable"]) == true && J.bool(valueButtons?["resting"]) == true,
              ["valueButtons": Log.plain(valueButtons)])

        // Check the smallest supported frame in the real WebView. Vertical scrolling is intentional; no control
        // should force horizontal scrolling or push the secret actions outside the available width.
        let originalFrame = ww.window.frame
        ww.window.setFrame(NSRect(origin: originalFrame.origin, size: ww.window.minSize), display: true)
        let compactShots = await both("window-project-compact")
        let compact = await js("""
            const main = document.querySelector('.main');
            const actions = [...document.querySelectorAll('.entry-actions')].map(e => e.getBoundingClientRect());
            return { width: innerWidth, height: innerHeight,
                     fits: document.documentElement.scrollWidth <= innerWidth && main.scrollWidth <= main.clientWidth
                       && actions.every(r => r.left >= main.getBoundingClientRect().left && r.right <= innerWidth) }
            """) as? [String: Any]
        check("react.compact-layout", J.bool(compact?["fits"]) == true, ["layout": Log.plain(compact), "snapshots": compactShots])
        checkWindowChrome("window.compact-drag-region-and-native-controls")
        ww.window.setFrame(originalFrame, display: true)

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
            ["call": "reveal", "projectId": Self.api, "env": "prod", "name": "A", "anchor": ["x": "1"]],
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

        // ------------------------------------------------------------------------------------------------ reveal, copy
        _ = await js("document.body.dataset.old = 'yes'; setTimeout(() => location.reload(), 0); return true")
        _ = await ww.waitFor("document.body.dataset.old !== 'yes' && document.querySelector('[data-testid=project-name]')?.textContent === 'api'", timeout: 8)
        _ = await click("[data-env=prod]")
        _ = await ww.waitFor("!!document.querySelector('[data-reveal=PSQL_URL]')")
        let nameBoard = NSPasteboard.withUniqueName()
        let previousNameBoard = bridge.namePasteboard
        bridge.namePasteboard = nameBoard
        let generalBeforeNameCopy = NSPasteboard.general.changeCount
        let readsBeforeNameCopy = logged("get").count
        _ = await js("document.querySelector('[data-copy-name=PSQL_URL]').focus(); return true")
        let nameHint = await ww.waitFor("!!document.querySelector('[data-copy-name=PSQL_URL] .lucide-copy') && !document.querySelector('[role=tooltip]')")
        _ = await click("[data-copy-name=PSQL_URL]")
        let nameCopied = await ww.waitFor("!!document.querySelector('[data-copy-name=PSQL_URL] .lucide-check') && !document.querySelector('[role=tooltip]')")
        check("copy_name.native-pasteboard-and-checkmark", nameHint && nameCopied
              && nameBoard.string(forType: .string) == "PSQL_URL" && logged("get").count == readsBeforeNameCopy
              && NSPasteboard.general.changeCount == generalBeforeNameCopy,
              ["copyIcon": nameHint, "copied": nameCopied, "snapshots": await both("window-copy-name")])
        let nameLayout = await js("const el = document.querySelector('.entry-name'); const style = getComputedStyle(el); return style.textOverflow !== 'ellipsis' && style.whiteSpace === 'nowrap' && el.scrollWidth <= el.clientWidth")
        check("copy_name.full-name-on-one-line", nameLayout as? Bool == true)
        var invalidNamesRefused = true
        for invalid in ["", "NOT A NAME", "API_KEY\n", "API_KEY=value", String(repeating: "A", count: Validate.maxName + 1)] {
            let reply = await call(["call": "copy_name", "name": invalid])
            invalidNamesRefused = invalidNamesRefused && J.bool(reply["ok"]) == false
        }
        check("copy_name.rejects-invalid-names", invalidNamesRefused && nameBoard.string(forType: .string) == "PSQL_URL")
        _ = await js("document.querySelector('[data-copy-name=PSQL_URL]').blur(); return true")
        bridge.namePasteboard = previousNameBoard
        nameBoard.releaseGlobally()
        let revealedBefore = canned.revealed.count
        _ = await click("[data-reveal=PSQL_URL]")
        _ = await ww.waitFor("true", timeout: 0.1)
        var waited = 0
        while canned.revealed.count == revealedBefore && waited < 50 { try? await Task.sleep(nanoseconds: 100_000_000); waited += 1 }
        let gets = logged("get")
        let lastGet = gets.last ?? [:]
        let html1 = await html()
        check("reveal.native-only", canned.revealed.last == "PSQL_URL" && lastGet["purpose"] as? String == "reveal" && lastGet["deliver"] == nil
              && leaks(html1).isEmpty, ["renderedNatively": canned.revealed, "get": ["purpose": lastGet["purpose"] ?? NSNull(), "name": lastGet["name"] ?? NSNull()],
                                       "domContainsValue": !leaks(html1).isEmpty, "snapshot": "native-reveal-popover"])

        canned.passphrases = [Self.passphrase]
        let r2 = await call(["call": "reveal", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY", "anchor": ["x": 10, "y": 20, "width": 60, "height": 22]])
        check("reveal.needs-unlock-once-no-durations", (r2["ok"] as? Bool) == true && r2["response"] == nil && canned.asks.last?.canGrant == false
              && canned.revealed.last == "STRIPE_KEY", ["reply": r2, "sheetTitle": canned.asks.last?.title ?? "", "snapshot": "native-passphrase-sheet-once"])

        let pb = NSPasteboard.general.changeCount
        let copyRequestsBefore = logged("get").count
        _ = await click("[data-copy=STRIPE_KEY]")
        waited = 0
        while logged("get").count == copyRequestsBefore && waited < 50 { try? await Task.sleep(nanoseconds: 100_000_000); waited += 1 }
        let copiedQuietly = await ww.waitFor("document.querySelector('[data-testid=app]')?.getAttribute('aria-busy') === 'false' && !document.querySelector('[data-testid=notice]')")
        let lastCopy = logged("get").last ?? [:]
        check("copy.agent-writes-the-pasteboard", copiedQuietly && logged("get").count == copyRequestsBefore + 1
              && lastCopy["purpose"] as? String == "copy" && lastCopy["deliver"] as? String == "clipboard"
              && NSPasteboard.general.changeCount == pb, [
            "get": ["purpose": lastCopy["purpose"] ?? NSNull(), "deliver": lastCopy["deliver"] ?? NSNull()],
            "notice": await text("[data-testid=notice]") ?? "", "generalPasteboardUnchanged": NSPasteboard.general.changeCount == pb,
        ])

        // Clicking the revealed value closes it, then asks the agent to authenticate a separate clipboard copy.
        // The canned presenter drives the real native control; the real pasteboard stays unchanged throughout.
        setMode("copy-passphrase")
        canned.passphrases = [Self.passphrase]
        _ = await call(["call": "reveal", "projectId": Self.api, "env": "prod", "name": "PSQL_URL"])
        let revealedControl = canned.revealControl
        let entered = NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
                                             windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)!
        revealedControl?.mouseEntered(with: entered)
        let hoverReady = revealedControl?.hovered == true && revealedControl?.acceptsFirstResponder == true && canned.revealAccessible
        let copyGetsBefore = logged("get").count
        let copyAsksBefore = canned.asks.count
        let copyEventsBefore = copyEvents().count
        let mouse = NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [], timestamp: 0,
                                       windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
        revealedControl?.mouseDown(with: mouse)
        let nativeCopy = await waitForCopy(after: copyEventsBefore)
        let nativeReply = nativeCopy["reply"] as? [String: Any]
        let copyGets = Array(logged("get").dropFirst(copyGetsBefore))
        check("reveal.click-copies-with-fresh-auth", hoverReady && canned.revealControl == nil && revealedControl?.isEnabled == false
              && revealedControl?.accessibilityValue() as? String == ""
              && nativeCopy["name"] as? String == "PSQL_URL" && J.bool(nativeReply?["ok"]) == true && nativeReply?["response"] == nil
              && copyGets.count == 2 && copyGets.allSatisfy { $0["purpose"] as? String == "copy" && $0["deliver"] as? String == "clipboard"
                  && $0["name"] as? String == "PSQL_URL" && ($0["project"] as? [String: Any])?["id"] as? String == Self.api && $0["env"] as? String == "prod" }
              && copyGets.first?["auth"] == nil && canned.asks.count == copyAsksBefore + 1 && canned.asks.last?.canGrant == false
              && NSPasteboard.general.changeCount == pb && leaks(Log.json(nativeCopy)).isEmpty,
              ["hoverAndKeyboard": hoverReady, "copyRequests": copyGets.count, "event": nativeCopy, "revealedValueClosed": canned.revealControl == nil])

        canned.passphrases = [nil]
        _ = await call(["call": "reveal", "projectId": Self.api, "env": "prod", "name": "PSQL_URL"])
        let cancelEventsBefore = copyEvents().count
        let space = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0,
                                    context: nil, characters: " ", charactersIgnoringModifiers: " ", isARepeat: false, keyCode: 49)!
        canned.revealControl?.keyDown(with: space)
        let cancelledCopy = await waitForCopy(after: cancelEventsBefore)
        check("reveal.keyboard-copy-cancelled", J.bool((cancelledCopy["reply"] as? [String: Any])?["cancelled"]) == true
              && canned.revealControl == nil && NSPasteboard.general.changeCount == pb && leaks(Log.json(cancelledCopy)).isEmpty,
              ["event": cancelledCopy])

        setMode("copy-denied")
        _ = await call(["call": "reveal", "projectId": Self.api, "env": "prod", "name": "PSQL_URL"])
        let deniedEventsBefore = copyEvents().count
        let pressed = canned.revealControl?.accessibilityPerformPress() == true
        let deniedCopy = await waitForCopy(after: deniedEventsBefore)
        let deniedReply = deniedCopy["reply"] as? [String: Any]
        check("reveal.accessible-copy-denied", pressed && J.bool(deniedReply?["ok"]) == false
              && (deniedReply?["error"] as? [String: Any])?["code"] as? String == "denied" && deniedReply?["response"] == nil
              && canned.revealControl == nil && NSPasteboard.general.changeCount == pb && leaks(Log.json(deniedCopy)).isEmpty,
              ["event": deniedCopy])
        setMode("normal")
        canned.passphrases = [Self.passphrase]

        // ------------------------------------------------------------------------------------------------ shadcn overlays under the real CSP
        _ = await js("""
            window.__overlayCsp = [];
            document.addEventListener('securitypolicyviolation', e => window.__overlayCsp.push(e.effectiveDirective));
            const trigger = document.querySelector('[data-more=PSQL_URL]');
            trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
            """)
        let menuOpen = await ww.waitFor("!!document.querySelector('[role=menu]')")
        let menuShots = await both("window-entry-menu")
        let menuLayout = await js("""
            const r = document.querySelector('[role=menu]')?.getBoundingClientRect();
            return { fits: !!r && r.width <= 220 && r.height <= 170 && r.right <= innerWidth && r.bottom <= innerHeight,
                     items: [...document.querySelectorAll('[role=menuitem]')].map(e => e.textContent) }
            """) as? [String: Any]
        _ = await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
        _ = await ww.waitFor("!document.querySelector('[role=menu]')")

        // ------------------------------------------------------------------------------------------------ add secret form, settings
        _ = await click("[data-testid=add-secret]")
        let passwordReady = await ww.waitFor("document.querySelector('[data-testid=add-value]')?.type === 'password'")
        _ = await type("[data-testid=add-name]", "DATABASE_URL")
        _ = await type("[data-testid=add-notes]", "the main database")
        let blankBlocked = await js("return document.querySelector('[data-testid=add-enter-value]')?.disabled === true") as? Bool == true
        let draftText = "  " + Self.newValue + "  "
        _ = await type("[data-testid=add-value]", draftText)
        let passwordCanSave = await ww.waitFor("document.querySelector('[data-testid=add-enter-value]')?.disabled === false")
        let addShot = await snapshot("window-add-secret-light", dark: false)
        let addDark = await snapshot("window-add-secret-dark", dark: true)
        ww.webView.appearance = NSAppearance(named: .aqua)
        let controls = await js("""
            return [...document.querySelectorAll('[data-testid=add-form] input, [data-testid=add-form] button')]
              .map(el => { const s = getComputedStyle(el); return { name: el.dataset.testid ?? el.getAttribute('aria-label'),
                height: el.getBoundingClientRect().height, font: s.fontSize, line: s.lineHeight,
                border: s.borderWidth, borderStyle: s.borderStyle }; });
            """) as? [[String: Any]] ?? []
        check("react.consistent-controls", controls.count == 6 && controls.allSatisfy {
            abs(($0["height"] as? Double ?? 0) - 24) < 0.5 && $0["font"] as? String == "12px"
            && $0["line"] as? String == "16px" && $0["border"] as? String == "1px" && $0["borderStyle"] as? String == "solid"
        }, ["controls": controls])
        _ = await click("[role=dialog] [aria-label='Show value']")
        let eyePreserved = await ww.waitFor("document.querySelector('[data-testid=add-value]')?.type === 'text' && document.querySelector('[data-testid=add-value]')?.value === value", ["value": draftText])
        let revealedShot = await snapshot("window-add-secret-revealed-light", dark: false)
        _ = await click("[role=dialog] [aria-label='Hide value']")
        let remasked = await ww.waitFor("document.querySelector('[data-testid=add-value]')?.type === 'password' && document.querySelector('[data-testid=add-value]')?.value === value", ["value": draftText])
        check("password-input.mask-toggle-preserves-draft", passwordReady && blankBlocked && passwordCanSave && eyePreserved && remasked,
              ["passwordInput": passwordReady, "blankBlocked": blankBlocked, "canSave": passwordCanSave,
               "eyePreserved": eyePreserved, "remasked": remasked, "snapshots": [addShot, addDark, revealedShot]])

        let passwordOriginalFrame = ww.window.frame
        ww.window.setFrame(NSRect(origin: passwordOriginalFrame.origin, size: ww.window.minSize), display: true)
        let compactPasswordShots = await both("window-add-secret-compact")
        let compactPassword = await js("""
            const dialog = document.querySelector('[role=dialog]').getBoundingClientRect();
            const field = document.querySelector('[data-testid=add-value]').getBoundingClientRect();
            const controls = ['add-name','add-value','add-notes','add-cancel','add-enter-value'].map(id => document.querySelector(`[data-testid=${id}]`));
            const viewport = {left:0,top:0,right:innerWidth,bottom:innerHeight};
            const inside = (a,b) => a.left >= b.left-1 && a.top >= b.top-1 && a.right <= b.right+1 && a.bottom <= b.bottom+1;
            return { fieldHeight:field.height, modalRadius:getComputedStyle(document.querySelector('[role=dialog]')).borderRadius,
                     fits:document.documentElement.scrollWidth <= innerWidth && inside(field,dialog),
                     controlsVisible:controls.every(el => {const r=el.getBoundingClientRect(); return inside(r,dialog) && inside(r,viewport);}) };
            """) as? [String: Any]
        check("password-input.compact-layout", J.bool(compactPassword?["fits"]) == true && J.bool(compactPassword?["controlsVisible"]) == true
              && abs((J.number(compactPassword?["fieldHeight"]) ?? 0) - 24) < 1 && compactPassword?["modalRadius"] as? String == "12px",
              ["layout": Log.plain(compactPassword), "snapshots": compactPasswordShots])
        ww.window.setFrame(passwordOriginalFrame, display: true)

        // WebKit clamps password inputs to 524,288 UTF-16 units, even without maxlength. Three-byte BMP text
        // exceeds the byte limit below that browser cap, so the test exercises our UTF-8 validation itself.
        _ = await type("[data-testid=add-value]", String(repeating: "界", count: 349_526))
        let oversizedInput = await js("""
            const value = document.querySelector('[data-testid=add-value]')?.value ?? '';
            return { chars:value.length, bytes:new TextEncoder().encode(value).length };
            """) as? [String: Any]
        let oversizedRetained = J.int(oversizedInput?["chars"]) == 349_526 && J.int(oversizedInput?["bytes"]) == 1_048_578
        let oversizedVisible = await ww.waitFor("document.querySelector('[role=dialog]')?.textContent.includes('The value is larger than 1 MiB.') && document.querySelector('[data-testid=add-enter-value]')?.disabled === true")
        _ = await type("[data-testid=add-value]", draftText)
        let recovered = await ww.waitFor("document.querySelector('[data-testid=add-enter-value]')?.disabled === false")
        check("password-input.utf8-limit-blocks-save", oversizedRetained && oversizedVisible && recovered,
              ["input": Log.plain(oversizedInput), "errorVisible": oversizedVisible, "recovered": recovered])

        setMode("inline-save-error")
        let passwordAsksBefore = canned.asks.count
        let passwordSetsBefore = logged("set").count
        _ = await click("[data-testid=add-enter-value]")
        let failedSaveVisible = await ww.waitFor("document.querySelector('[role=dialog]')?.textContent.includes('Save failed (test).') && document.querySelector('[data-testid=add-enter-value]')?.disabled === false")
        let valueRetained = await js("return document.querySelector('[data-testid=add-value]')?.value === value && document.querySelector('[data-testid=add-name]')?.value === 'DATABASE_URL' && document.querySelector('[data-testid=add-notes]')?.value === 'the main database'", ["value": draftText]) as? Bool == true
        setMode("normal")
        _ = await click("[data-testid=add-enter-value]")
        let passwordSaved = await ww.waitFor("!document.querySelector('[role=dialog]') && !!document.querySelector('[data-entry=DATABASE_URL]')")
        let passwordSets = Array(logged("set").dropFirst(passwordSetsBefore))
        let exactValueSent = passwordSets.count == 2 && passwordSets.allSatisfy { ($0["value"] as? String).flatMap { Data(base64Encoded: $0) } == Data(draftText.utf8) }
        let afterSaveHasNoDraft = leaks(await html()).isEmpty
        check("password-input.save-retries-in-one-dialog", failedSaveVisible && valueRetained && passwordSaved && exactValueSent
              && canned.asks.count == passwordAsksBefore && afterSaveHasNoDraft,
              ["failureShown": failedSaveVisible, "retained": valueRetained, "saved": passwordSaved, "valueSentExactly": exactValueSent,
               "noAuthenticationSheet": canned.asks.count == passwordAsksBefore])

        _ = await click("[data-testid=add-secret]")
        let freshEmpty = await ww.waitFor("document.querySelector('[data-testid=add-value]')?.value === '' && document.querySelector('[data-testid=add-value]')?.type === 'password'")
        _ = await type("[data-testid=add-value]", Self.newValue)
        let oldPageSets = logged("set").count
        let staleDocument = await js("""
            return await window.webkit.messageHandlers.secrets.postMessage({call:'set_value', documentId:'old-page', project:{id:project},
              env:'prod', name:'OLD_PAGE', kind:'value', replace:false, value:draft});
            """, ["project": Self.api, "draft": Self.newValue]) as? [String: Any]
        let staleDocumentRejected = J.bool(staleDocument?["ok"]) == false && logged("set").count == oldPageSets
        _ = await click("[data-testid=add-cancel]")
        let passwordCancelClosed = await ww.waitFor("!document.querySelector('[role=dialog]')")
        let afterCancelHasNoDraft = leaks(await html()).isEmpty
        check("password-input.cancel-clears-and-stale-document-rejected", freshEmpty && staleDocumentRejected && passwordCancelClosed && afterCancelHasNoDraft,
              ["reopenedEmpty": freshEmpty, "staleDocumentRejected": staleDocumentRejected, "cancelClosed": passwordCancelClosed])
        _ = await click("[data-testid=add-secret]")
        _ = await type("[data-testid=add-value]", Self.newValue)
        bridge.sessionLocked()
        let lockCleared = await ww.waitFor("!document.querySelector('[data-testid=add-form]') && !!document.querySelector('[data-testid=window-locked]')")
        canned.passphrases = [Self.passphrase]
        _ = await call(["call": "window_session", "action": "unlock"])
        _ = await ww.waitFor("!!document.querySelector('[data-testid=project-pane]') && !document.querySelector('[data-testid=add-form]')")
        _ = await click("[data-testid=add-secret]")
        let unlockedEmpty = await ww.waitFor("document.querySelector('[data-testid=add-value]')?.value === '' && document.querySelector('[data-testid=add-value]')?.type === 'password'")
        _ = await click("[data-testid=add-cancel]")
        let afterLockHasNoDraft = leaks(await html()).isEmpty
        check("password-input.lock-clears-draft", lockCleared && unlockedEmpty && afterLockHasNoDraft,
              ["clearedOnLock": lockCleared, "reopenedEmpty": unlockedEmpty])
        // Edit keeps replacement entry in the same dialog, using the same ordinary password input.
        _ = await js("""
            const trigger = document.querySelector('[data-more=DATABASE_URL]'); trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown',bubbles:true,cancelable:true}));
            """)
        _ = await ww.waitFor("!!document.querySelector('[role=menu]')")
        _ = await js("[...document.querySelectorAll('[role=menuitem]')].find(el => el.textContent === 'Edit')?.click(); return true")
        _ = await ww.waitFor("!!document.querySelector('[data-testid=edit-change-value]')")
        _ = await click("[data-testid=edit-change-value]")
        let editPassword = await ww.waitFor("document.querySelector('[data-testid=edit-value]')?.type === 'password'")
        _ = await type("[data-testid=edit-value]", Self.newValue)
        _ = await type("[data-testid=edit-notes]", "")
        let editSetsBefore = logged("set").count
        _ = await click("[data-testid=edit-save]")
        let editSaved = await ww.waitFor("!document.querySelector('[role=dialog]')")
        let editRequest = logged("set").last ?? [:]
        let editValue = (editRequest["value"] as? String).flatMap { Data(base64Encoded: $0) }
        check("password-input.edit-stays-in-one-dialog", editPassword && editSaved && logged("set").count == editSetsBefore + 1
              && J.bool(editRequest["replace"]) == true && editRequest["name"] as? String == "DATABASE_URL"
              && editRequest["notes"] as? String == "" && editValue == Data(Self.newValue.utf8),
              ["passwordInput": editPassword, "saved": editSaved, "clearedNotes": editRequest["notes"] as? String == ""])
        _ = await click("[data-testid=add-secret]")
        _ = await type("[data-testid=add-value]", Self.newValue)
        _ = await js("document.body.dataset.reloadDraft = 'yes'; setTimeout(() => location.reload(), 0); return true")
        let reloadCleared = await ww.waitFor("document.body.dataset.reloadDraft !== 'yes' && !!document.querySelector('[data-testid=project-pane]') && !document.querySelector('[data-testid=add-form]')", timeout: 8)
        let afterReloadHasNoDraft = leaks(await html()).isEmpty
        check("password-input.reload-clears-draft", reloadCleared && afterReloadHasNoDraft)
        _ = await js("""
            window.__overlayCsp = [];
            document.addEventListener('securitypolicyviolation', e => window.__overlayCsp.push(e.effectiveDirective));
            """)
        _ = await click("[data-testid=project-settings]")
        let settingsOpen = await ww.waitFor("!!document.querySelector('[data-slot=dialog-content]')")
        let settingsHasNoScopeControls = await js("""
            const settings = document.querySelector('[role=dialog]');
            return !!settings && !settings.querySelector('input[type=radio], [role=radio], [role=radiogroup]')
                && !settings.textContent.includes('Where this project loads') && !settings.textContent.includes('Add a folder');
            """) as? Bool == true
        let settingsShot = await snapshot("window-settings-light", dark: false)
        _ = await js("""
            const trigger = document.querySelector('[data-testid=settings-default]');
            trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
            """)
        let selectOpen = await ww.waitFor("!!document.querySelector('[role=listbox]')")
        let selectShot = await snapshot("window-environment-select-light", dark: false)
        let overlayCsp = await js("return window.__overlayCsp") as? [String] ?? ["missing"]
        _ = await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
        _ = await ww.waitFor("!document.querySelector('[role=listbox]')")
        _ = await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))")
        check("react.forms", settingsOpen, ["snapshots": [addShot, settingsShot]])
        check("react.project-settings-no-scope-controls", settingsOpen && settingsHasNoScopeControls)
        check("react.shadcn-overlays", menuOpen && J.bool(menuLayout?["fits"]) == true && selectOpen && overlayCsp.isEmpty, [
            "menu": Log.plain(menuLayout), "selectOpen": selectOpen, "cspViolations": overlayCsp,
            "snapshots": menuShots + [selectShot],
        ])

        // ------------------------------------------------------------------------------------------------ + Environment: keyboard cancel, then save directly
        _ = await ww.waitFor("!document.querySelector('[role=dialog]')")
        let envWritesBefore = logged("env_add").count
        _ = await click("[data-testid=add-env]")
        let envModalOpen = await ww.waitFor("!!document.querySelector('[role=dialog] [data-testid=new-env-input]') && document.activeElement?.dataset.testid === 'new-env-input'")
        _ = await type("[data-testid=new-env-input]", "review")
        let envModalShots = await both("window-add-environment")
        _ = await js("document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))")
        let envCancelled = await ww.waitFor("!document.querySelector('[role=dialog]') && !document.querySelector('[data-env=review]') && document.activeElement?.dataset.testid === 'add-env'")
        let envCancelUnwritten = logged("env_add").count == envWritesBefore
        _ = await click("[data-testid=add-env]")
        let envReopenedEmpty = await ww.waitFor("document.querySelector('[role=dialog] [data-testid=new-env-input]')?.value === ''")
        _ = await type("[data-testid=new-env-input]", "review")
        _ = await click("[role=dialog] form button[type=submit]")
        let envSavedShown = await ww.waitFor("!document.querySelector('[role=dialog]') && !!document.querySelector('[data-env=review][aria-selected=true]:not(.draft)') && !!document.querySelector('[data-testid=empty-tab]') && !document.querySelector('[data-testid=draft-tab]') && !document.querySelector('[data-testid=create-empty-env]')")
        let envSavedFocused = await ww.waitFor("document.activeElement?.dataset.env === 'review'")
        let envSavedShots = await both("window-environment-created")
        let envList = await call(["call": "request", "body": ["type": "list"]])
        let envProject = ((envList["response"] as? [String: Any])?["projects"] as? [[String: Any]])?.first { $0["id"] as? String == Self.api }
        let envPersisted = (envProject?["environments"] as? [[String: Any]])?.contains { $0["name"] as? String == "review" } == true
        _ = await click("[data-env=prod]")
        let envSwitched = await ww.waitFor("!!document.querySelector('[data-env=review]') && !!document.querySelector('[data-env=prod][aria-selected=true]')")
        let envRequest = logged("env_add").last ?? [:]
        let envWrittenOnce = logged("env_add").count == envWritesBefore + 1
        check("environment.modal-cancel-and-save", envModalOpen && envCancelled && envCancelUnwritten && envReopenedEmpty && envSavedShown
              && envSavedFocused && envSwitched && envWrittenOnce && envPersisted
              && envRequest["name"] as? String == "review" && (envRequest["project"] as? [String: Any])?["id"] as? String == Self.api, [
            "modalOpen": envModalOpen, "keyboardCancelled": envCancelled, "reopenedEmpty": envReopenedEmpty,
            "savedShown": envSavedShown, "savedFocused": envSavedFocused, "persisted": envPersisted,
            "cancelDidNotWrite": envCancelUnwritten, "writtenOnce": envWrittenOnce, "snapshots": envModalShots + envSavedShots,
        ])

        // ------------------------------------------------------------------------------------------------ + New project with the folder chooser
        let work = paths.home + "/work/repo-fresh"
        try? FileManager.default.createDirectory(atPath: work, withIntermediateDirectories: true)
        canned.folder = work
        _ = await js("window.__newProjectBackground = document.querySelector('[data-testid=project-pane]'); return true")
        _ = await click("[data-testid=new-project]")
        _ = await ww.waitFor("!!document.querySelector('[role=dialog] [data-testid=new-project-form]')")
        _ = await click("[data-testid=choose-folder]")
        let chose = await ww.waitFor("document.querySelector('[data-testid=chosen-dir]')?.textContent.endsWith('/repo-fresh')")
        let dirReq = logged("describe_dir").last ?? [:]
        let form = await js("""
            const form = document.querySelector('[data-testid=new-project-form]');
            const dialog = form?.closest('[role=dialog]');
            const background = window.__newProjectBackground;
            delete window.__newProjectBackground;
            return { name: document.querySelector('[data-testid=new-name]')?.value ?? null,
                     submit: document.querySelector('[data-testid=new-continue]')?.textContent ?? null,
                     scopeControls: form?.querySelectorAll('input[type=radio], [role=radio], [role=radiogroup]').length ?? -1,
                     inDialog: !!dialog,
                     backgroundMounted: !!background && background.isConnected
                         && document.querySelector('[data-testid=project-pane]') === background && !dialog?.contains(background) }
            """) as? [String: Any]
        let newShot = await both("window-new-project")
        let addsBefore = logged("project_add").count
        setMode("project-add-error")
        _ = await click("[data-testid=new-continue]")
        let errorShown = await ww.waitFor("document.querySelector('[role=dialog]')?.textContent.includes('Project creation failed (test).') && !document.querySelector('[data-testid=new-continue]')?.disabled")
        let failedForm = await js("""
            return { name: document.querySelector('[data-testid=new-name]')?.value ?? null,
                     folder: document.querySelector('[data-testid=chosen-dir]')?.textContent ?? null,
                     scopeControls: document.querySelectorAll('[data-testid=new-project-form] input[type=radio], [data-testid=new-project-form] [role=radio]').length,
                     background: document.querySelector('[data-testid=project-name]')?.textContent ?? null,
                     draft: !!document.querySelector('[data-testid=draft-entry]') }
            """) as? [String: Any]
        let errorShot = await snapshot("window-new-project-error-light", dark: false)
        check("new-project.failed-create-keeps-form", errorShown && logged("project_add").count == addsBefore + 1
              && failedForm?["name"] as? String == "repo-fresh" && (failedForm?["folder"] as? String)?.hasSuffix("/repo-fresh") == true
              && J.int(failedForm?["scopeControls"]) == 0
              && failedForm?["background"] as? String == "api" && J.bool(failedForm?["draft"]) == false,
              ["form": Log.plain(failedForm), "errorShown": errorShown, "snapshot": errorShot])
        setMode("normal")
        _ = await click("[data-testid=new-continue]")
        let createdDirectly = await ww.waitFor("document.querySelector('[data-testid=project-name]')?.textContent === 'repo-fresh' && document.querySelector('[data-testid=project-pane]')?.dataset.draft !== 'true' && !!document.querySelector('[data-testid=empty-tab]') && !document.querySelector('[data-testid=create-empty-project]')")
        let dialogGone = await ww.waitFor("!document.querySelector('[role=dialog]')")
        let persistedList = await call(["call": "request", "body": ["type": "list"]])
        let persisted = ((persistedList["response"] as? [String: Any])?["projects"] as? [[String: Any]])?.first { $0["name"] as? String == "repo-fresh" }
        let addRequest = logged("project_add").last ?? [:]
        let emptyProject = (persisted?["entries"] as? [Any])?.isEmpty == true
        let persistedScope = (persisted?["scopes"] as? [[String: Any]])?.first
        let createdShot = await snapshot("window-new-project-created-light", dark: false)
        check("new-project.choose-folder-creates-empty-project", chose && createdDirectly && dialogGone && emptyProject
              && logged("project_add").count == addsBefore + 2 && addRequest["name"] as? String == "repo-fresh"
              && persistedScope?["kind"] as? String == "repo" && persistedScope?["identity"] as? String == "github.com/acme/repo-fresh"
              && J.bool(form?["inDialog"]) == true
              && J.bool(form?["backgroundMounted"]) == true && (dirReq["dir"] as? String)?.hasSuffix("/repo-fresh") == true
              && (form?["name"] as? String) == "repo-fresh" && form?["submit"] as? String == "Create project"
              && J.int(form?["scopeControls"]) == 0, [
            "describe_dir": dirReq["dir"] ?? NSNull(), "form": Log.plain(form), "dialogGone": dialogGone,
            "projectId": persisted?["id"] ?? NSNull(), "emptyProject": emptyProject, "snapshots": newShot + [createdShot],
        ])

        // A folder may be selected before git init: save its future local repository identity immediately.
        let futureFolder = paths.home + "/work/not-yet-git"
        try? FileManager.default.createDirectory(atPath: futureFolder, withIntermediateDirectories: true)
        canned.folder = futureFolder
        _ = await click("[data-testid=new-project]")
        _ = await ww.waitFor("!!document.querySelector('[role=dialog] [data-testid=new-project-form]')")
        _ = await type("[data-testid=new-name]", "not-yet-git")
        let requiresFolder = await ww.waitFor("document.querySelector('[data-testid=new-continue]')?.disabled === true")
        _ = await click("[data-testid=choose-folder]")
        let futureChosen = await ww.waitFor("document.querySelector('[data-testid=chosen-dir]')?.textContent.endsWith('/not-yet-git') && !document.querySelector('[data-testid=new-continue]')?.disabled")
        let futureDir = HomePaths.realPath(futureFolder) ?? futureFolder
        let futureAddsBefore = logged("project_add").count
        _ = await click("[data-testid=new-continue]")
        let futureCreated = await ww.waitFor("!document.querySelector('[role=dialog]') && document.querySelector('[data-testid=project-name]')?.textContent === 'not-yet-git' && !!document.querySelector('[data-testid=empty-tab]')")
        let futureAdd = logged("project_add").last ?? [:]
        let futureScopes = futureAdd["scopes"] as? [[String: Any]] ?? []
        let futureHeader = await ww.waitFor("!document.querySelector('[data-testid=project-pane] .scope-label') && document.querySelector('[data-testid=project-pane] .meta')?.textContent === '' && getComputedStyle(document.querySelector('[data-testid=project-pane] .meta')).height === '20px'")
        check("new-project.before-git-init", requiresFolder && futureChosen && futureCreated
              && !FileManager.default.fileExists(atPath: futureDir + "/.git")
              && logged("project_add").count == futureAddsBefore + 1 && futureScopes.count == 1
              && futureScopes.first?["kind"] as? String == "repo" && futureScopes.first?["identity"] as? String == "dir:\(futureDir)/.git"
              && futureHeader, ["requiresFolder": requiresFolder, "folder": futureDir, "repository": futureScopes, "headerHasNoScopeText": futureHeader])

        // Old catch-all metadata remains browseable without a scope editor or implicit directory match.
        bridge.push(["event": "select", "selection": ["kind": "project", "projectId": "44444444-4444-4444-8444-444444444444"]])
        let legacyViewable = await ww.waitFor("document.querySelector('[data-testid=project-name]')?.textContent === 'global' && !!document.querySelector('[data-entry=OPENAI_API_KEY]') && !document.querySelector('[data-testid=project-pane] .scope-label')")
        check("selection.legacy-project-remains-viewable", legacyViewable)

        // ------------------------------------------------------------------------------------------------ selection pushes
        bridge.push(["event": "select", "selection": ["kind": "create", "name": "web", "scope": ["kind": "repo", "identity": "github.com/acme/web"]]])
        let created = await ww.waitFor("document.querySelector('[data-testid=draft-entry] .project-name')?.textContent === 'web' && document.querySelector('[data-testid=draft-entry] .draft-status')?.textContent === 'Draft'")
        let draftHeader = await ww.waitFor("!document.querySelector('[data-testid=project-pane] .scope-label') && document.querySelector('[data-testid=project-pane] .meta')?.textContent === '' && !document.querySelector('.draft-notes')")
        let createShots = await both("window-create-project")
        check("selection.create-draft", created && draftHeader, ["headerHasNoScopeText": draftHeader, "snapshots": createShots])

        // Adding an environment while a CLI-suggested project is still a draft saves both in a single env_add.
        let atomicProjectsBefore = logged("project_add").count
        let atomicEnvsBefore = logged("env_add").count
        _ = await click("[data-testid=add-env]")
        _ = await ww.waitFor("!!document.querySelector('[role=dialog] [data-testid=new-env-input]')")
        _ = await type("[data-testid=new-env-input]", "preview")
        _ = await click("[role=dialog] form button[type=submit]")
        let atomicSaved = await ww.waitFor("!document.querySelector('[role=dialog]') && document.querySelector('[data-testid=project-name]')?.textContent === 'web' && document.querySelector('[data-testid=project-pane]')?.dataset.draft !== 'true' && !!document.querySelector('[data-env=preview][aria-selected=true]:not(.draft)') && !document.querySelector('[data-testid=draft-entry]')")
        let atomicRequest = logged("env_add").last ?? [:]
        let atomicCreate = (atomicRequest["create"] as? [String: Any])?["project"] as? [String: Any]
        let atomicList = await call(["call": "request", "body": ["type": "list"]])
        let atomicProject = ((atomicList["response"] as? [String: Any])?["projects"] as? [[String: Any]])?.first { $0["name"] as? String == "web" }
        let atomicEnv = (atomicProject?["environments"] as? [[String: Any]])?.contains { $0["name"] as? String == "preview" } == true
        check("environment.saves-suggested-project-and-env-once", atomicSaved && atomicEnv
              && logged("env_add").count == atomicEnvsBefore + 1 && logged("project_add").count == atomicProjectsBefore
              && atomicRequest["project"] == nil && atomicRequest["name"] as? String == "preview" && atomicCreate?["name"] as? String == "web"
              && (atomicProject?["entries"] as? [Any])?.isEmpty == true,
              ["savedDirectly": atomicSaved, "environmentPersisted": atomicEnv, "request": atomicRequest])

        bridge.push(["event": "select", "selection": ["kind": "project", "projectId": Self.billing]])
        let pushed = await ww.waitFor("document.querySelector('[data-testid=project-name]')?.textContent === 'billing'")
        check("selection.push-project", pushed, ["header": await text("[data-testid=project-name]") ?? ""])

        _ = await click(".side [data-project=api]")
        _ = await ww.waitFor("document.querySelector('[data-testid=project-name]')?.textContent === 'api'")
        try? await Task.sleep(nanoseconds: 300_000_000)
        let saved = WindowState.load(paths.windowState)
        var st2 = stat()
        let mode = stat(paths.windowState, &st2) == 0 ? Int(st2.st_mode & 0o777) : -1
        check("remember_selection.window-json", saved.lastProjectId == Self.api && mode == 0o600, ["lastProjectId": saved.lastProjectId ?? NSNull(), "mode": String(mode, radix: 8)])

        // ------------------------------------------------------------------------------------------------ fresh read authentication uses only a transparent focus guard
        let yields0 = approval.yields
        setMode("slow-read")
        _ = await js("window.__slow = window.webkit.messageHandlers.secrets.postMessage({ call: 'reveal', projectId: p, env: 'prod', name: 'PSQL_URL' }).then(r => JSON.stringify(r))", ["p": Self.api])
        let overlay = await ww.waitFor("!!document.querySelector('[data-testid=approval]')", timeout: 1.2)
        let shieldOn = ww.shield.active
        let concurrent = await call(["call": "reveal", "projectId": Self.api, "env": "prod", "name": "PSQL_URL"])
        let setsDuringApproval = logged("set").count
        let concurrentSave = await call(["call": "set_value", "project": ["id": Self.api], "env": "prod", "name": "BUSY_WRITE",
                                         "kind": "value", "replace": false, "value": Self.newValue])
        let saveBlockedDuringApproval = J.bool(concurrentSave["ok"]) == false && logged("set").count == setsDuringApproval
        let approvalShot = await snapshot("window-approval-light", dark: false)
        let slow = await js("return await window.__slow") as? String
        setMode("normal")
        let gone = await ww.waitFor("!document.querySelector('[data-testid=approval]')")
        let cErr = (concurrent["error"] as? [String: Any])?["message"] as? String ?? ""
        check("approval.read-focus-guard-one-at-a-time", overlay && shieldOn && !ww.shield.active && gone && approval.yields == yields0 + 1
              && cErr.contains("waiting for approval") && (slow ?? "").contains("\"ok\":true") && saveBlockedDuringApproval, [
            "overlayShown": overlay, "shieldDuring": shieldOn, "shieldAfter": ww.shield.active, "yields": approval.yields - yields0,
            "concurrentReply": cErr, "saveBlockedDuringApproval": saveBlockedDuringApproval, "snapshot": approvalShot,
        ])
        let polls = Set(Validate.neverApproval)
        check("approval.no-yield-for-reads", polls.isSuperset(of: ["status", "list", "grants_list"]) && approval.sent.allSatisfy { !polls.contains($0) },
              ["approvalLoopSentTypes": Array(Set(approval.sent)).sorted()])

        // ------------------------------------------------------------------------------------------------ sessions
        _ = await click("[data-testid=sessions-entry]")
        let sessions = await ww.waitFor("document.querySelectorAll('[data-token]').length === 1 && document.querySelectorAll('[data-grant]').length === 1")
        let tokenText = await text("[data-token]") ?? ""
        let sessShots = await both("window-sessions")
        _ = await click("[data-token] button")
        let revoked = await ww.waitFor("document.querySelectorAll('[data-token]').length === 0")
        let rv = logged("grant_revoke").last ?? [:]
        check("sessions.view-and-revoke", sessions && revoked && tokenText.contains("calls itself “claude: fix the payments test”")
              && tokenText.contains("until claude (4242) exits") && rv["id"] as? String == "7b7b7b7b-0000-4000-8000-000000000002", [
            "token": tokenText, "revoked": rv["id"] ?? NSNull(), "snapshots": sessShots,
        ])

        // ------------------------------------------------------------------------------------------------ empty, setup, migration
        _ = await click(".side [data-project=api]")
        _ = await ww.waitFor("document.querySelector('[data-testid=project-name]')?.textContent === 'api'")
        setMode("empty")
        nudge()
        let empty = await ww.waitFor("!!document.querySelector('[data-testid=empty-vault]')", timeout: 6)
        let emptyShot = await snapshot("window-empty-light", dark: false)
        check("empty.vault", empty, ["snapshot": emptyShot])
        setMode("novault")
        nudge()
        let setupShown = await ww.waitFor("!!document.querySelector('[data-testid=setup]')", timeout: 6)
        let setupShots = await both("window-setup")
        _ = await click("[data-testid=setup-start]")
        let ready = await ww.waitFor("!document.querySelector('[data-testid=setup]') && !!document.querySelector('[data-testid=project-pane]') && !document.querySelector('[data-testid=notice]')", timeout: 6)
        let setupReq = logged("setup").last ?? [:]
        let setupPage = await js("return { busy: document.querySelector('[data-testid=app]')?.getAttribute('aria-busy'), notice: document.querySelector('[data-testid=notice]')?.textContent ?? null, view: document.querySelector('main')?.dataset.view }") as? [String: Any]
        check("setup.native-passphrase-sheet", setupShown && ready && setupReq["passphrase"] as? String == Self.passphrase && canned.calls.contains("setup"), [
            "setupSent": setupReq["passphrase"] != nil, "snapshots": setupShots + ["native-setup-sheet"], "page": Log.plain(setupPage),
            "presenterCalls": canned.calls, "approvalBusy": approval.busy,
        ])
        setMode("format1")
        nudge()
        let mig = await ww.waitFor("!!document.querySelector('[data-testid=migration]')", timeout: 6)
        let migShots = await both("window-migration")
        let migText = await text("[data-testid=migration]") ?? ""
        check("migration.notice", mig && migText.contains("secrets migrate"), ["snapshots": migShots])
        setMode("normal")
        nudge()
        _ = await ww.waitFor("!!document.querySelector('[data-testid=project-pane]')", timeout: 6)

        // ------------------------------------------------------------------------------------------------ stored values/auth never reach replies; typed drafts leave no mounted DOM
        let finalHtml = await html()
        let replyLeaks = bridge.replies.flatMap(leaks)
        let pushLeaks = bridge.pushes.flatMap(leaks)
        check("bridge.no-secret-in-page", leaks(finalHtml).isEmpty && replyLeaks.isEmpty && pushLeaks.isEmpty && !bridge.replies.isEmpty, [
            "repliesScanned": bridge.replies.count, "pushesScanned": bridge.pushes.count, "domLeaks": leaks(finalHtml), "replyLeaks": replyLeaks, "pushLeaks": pushLeaks,
            "searchedFor": ["the fake value and its base64", "the fake token", "the canned passphrase", "the submitted draft and its base64 after the form closed", "what the page typed as auth"],
        ])

        // ------------------------------------------------------------------------------------------------ CSP enforced
        let csp = await js("""
            const v = [];
            document.addEventListener('securitypolicyviolation', e => v.push(e.effectiveDirective + ' ' + e.blockedURI));
            let fetchBlocked = false;
            try { await fetch('https://example.invalid/x'); } catch (e) { fetchBlocked = true; }
            let fetchOwnBlocked = false;
            try { await fetch('lsw://app/app.css'); } catch (e) { fetchOwnBlocked = true; }
            await new Promise(r => { const i = new Image(); i.onerror = r; i.onload = r; i.src = 'https://example.invalid/i.png'; setTimeout(r, 1500); });
            const s = document.createElement('script'); s.textContent = 'window.__injected = 1'; document.head.appendChild(s);
            const s2 = document.createElement('script'); s2.src = 'https://example.invalid/x.js'; document.head.appendChild(s2);
            const st = document.createElement('style'); st.textContent = 'body { --injected: 1 }'; document.head.appendChild(st);
            let evalBlocked = false; try { eval('1'); } catch (e) { evalBlocked = true; }
            let fnBlocked = false; try { new Function('return 1')(); } catch (e) { fnBlocked = true; }
            let wsBlocked = false; try { new WebSocket('wss://example.invalid/'); } catch (e) { wsBlocked = true; }
            const f = document.createElement('iframe'); f.src = 'lsw://app/index.html'; document.body.appendChild(f);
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

        // ------------------------------------------------------------------------------------------------ navigation locked to lsw://app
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
        check("load.navigation-restricted", (nav?["href"] as? String) == "lsw://app/index.html" && (nav?["popup"] is NSNull)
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
        let selectable = await js("return getComputedStyle(document.body).webkitUserSelect || getComputedStyle(document.body).userSelect") as? String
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
            "bodyUserSelect": selectable ?? NSNull(),
            "NSQuitAlwaysKeepsWindows": UserDefaults.standard.bool(forKey: "NSQuitAlwaysKeepsWindows"),
            "ApplePersistenceIgnoreState": UserDefaults.standard.bool(forKey: "ApplePersistenceIgnoreState"),
            "menu": ["quit⌘Q": hasItem("q", "terminate:"), "close⌘W": hasItem("w", "performClose:"), "copy⌘C": hasItem("c", "copy:"),
                     "paste⌘V": hasItem("v", "paste:"), "selectAll⌘A": hasItem("a", "selectAll:")],
        ]
        check("hardening", (inspectable as? Bool) == false && !ww.webView.configuration.websiteDataStore.isPersistent
              && ww.webView.registeredDraggedTypes.isEmpty && probeMenu.items.isEmpty && !ww.window.isRestorable && ww.window.sharingType == .none
              && !prefs.javaScriptCanOpenWindowsAutomatically && !prefs.isFraudulentWebsiteWarningEnabled && !ww.webView.allowsLinkPreview
              && selectable == "none" && !UserDefaults.standard.bool(forKey: "NSQuitAlwaysKeepsWindows")
              && UserDefaults.standard.bool(forKey: "ApplePersistenceIgnoreState")
              && hasItem("q", "terminate:") && hasItem("w", "performClose:") && hasItem("c", "copy:") && hasItem("v", "paste:") && hasItem("a", "selectAll:"), hard)

        // No network port: the window process holds no TCP/UDP socket.
        let me = Int(getpid())
        let inet = shell("/usr/sbin/lsof", ["-nP", "-a", "-p", "\(me)", "-i"])
        check("load.no-network-port", inet.isEmpty, ["lsof -i (window process)": inet.isEmpty ? "none" : inet])

        // ------------------------------------------------------------------------------------------------ WebContent crash
        // Only when exactly one WebContent process appeared while our page loaded (no private WebKit API to ask which
        // one is ours): never kill another app's.
        let pids = mine
        _ = await js("document.body.dataset.stale = 'yes'")
        let tKill = Date()
        let killed = pids.count == 1 && kill(pid_t(pids.first!), SIGKILL) == 0
        let back = await ww.waitFor("document.body.dataset.stale !== 'yes' && document.querySelector('[data-testid=project-name]')?.textContent === 'api'", timeout: 10)
        check("lifecycle.webcontent-killed-recovers", killed && back && ww.contentProcessTerminations >= 1, [
            "killedPids": Array(pids), "terminations": ww.contentProcessTerminations, "recoveryMs": Int(Date().timeIntervalSince(tKill) * 1000),
        ])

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

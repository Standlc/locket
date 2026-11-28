import AppKit
import WebKit

/// Waits for one navigation of a plain WKWebView (the loadFileURL comparison).
@MainActor
final class LoadWaiter: NSObject, WKNavigationDelegate {
    private var cont: CheckedContinuation<Bool, Never>?
    func wait() async -> Bool { await withCheckedContinuation { cont = $0 } }
    private func done(_ ok: Bool) { cont?.resume(returning: ok); cont = nil }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { done(true) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { done(false) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { done(false) }
}

/// `selftest`: every automated check that needs the WebView, in one process, offscreen, activation policy .prohibited.
/// One JSON line per check: {"check": "<label>.<name>", "ok": bool, "detail": {...}}.
@MainActor
final class SelfTest {
    let opts: Options
    let home: String
    let snaps: String
    let delegate: AppDelegate
    var ww: WebWindow!
    var bridge: Bridge!
    var failures = 0
    var checks = 0

    // Must match test/fake-daemon.mjs. Fake, but treated as a secret: never passed into the page.
    let fakeValue = "postgres://app:FAKE-VALUE-7f3a9c@db.internal/api"
    let cannedPassphrase = "correct horse battery staple (spike)"
    let cannedNewValue = "sk_test_FAKE-NEW-VALUE-51c2"
    var passphraseAsks: [String] = []
    var revealedNatively: [String] = []
    var editorFlags: [String: Bool] = [:]
    var webkitBefore: Set<Int> = []

    init(opts: Options, home: String, delegate: AppDelegate) {
        self.opts = opts
        self.home = home
        self.delegate = delegate
        snaps = opts.snapshots ?? "/dev/null"
    }

    func check(_ name: String, _ ok: Bool, _ detail: [String: Any] = [:]) {
        checks += 1
        if !ok { failures += 1 }
        Log.line(["check": "\(opts.label).\(name)", "ok": ok, "detail": detail])
    }

    func snap(_ name: String) -> String { snaps + "/" + name }

    func webkitProcesses() -> [Int: (rss: Int, comm: String)] {
        var out: [Int: (Int, String)] = [:]
        for line in shell("/bin/ps", ["-A", "-o", "pid=,rss=,comm="]).split(separator: "\n") where line.contains("com.apple.WebKit") {
            let f = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
            if f.count == 3, let pid = Int(f[0]), let rss = Int(f[1]) { out[pid] = (rss, String(f[2])) }
        }
        return out
    }

    func run() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 90) {
            Log.line(["check": "\(self.opts.label).watchdog", "ok": false, "detail": ["message": "selftest did not finish in 90 s"]])
            exit(2)
        }
        Task { @MainActor in
            await self.steps()
        }
    }

    func steps() async {
        webkitBefore = Set(webkitProcesses().keys)
        bridge = Bridge(socketPath: home + "/agent.sock")
        bridge.selection = ["project": "api"]
        bridge.askPassphrase = { [unowned self] reason in
            passphraseAsks.append(reason)
            let (view, _) = NativeViews.passphraseSheet(reason: reason)
            _ = try? NativeViews.render(view, to: snap("native-passphrase-sheet.png"))
            return cannedPassphrase
        }
        bridge.askValue = { [unowned self] name in
            let (view, text) = NativeViews.valueEditor(name: name)
            editorFlags = NativeViews.secretTextViewFlags(text)
            _ = try? NativeViews.render(view, to: snap("native-value-editor.png"))
            return Data(cannedNewValue.utf8)
        }
        bridge.presentReveal = { [unowned self] name, value, _ in
            let text = String(decoding: value, as: UTF8.self)
            revealedNatively.append(name)
            _ = try? NativeViews.render(NativeViews.revealView(name: name, value: text, seconds: 30), to: snap("native-reveal-popover.png"))
            return 30
        }

        let webRoot = opts.webRoot
        ww = WebWindow(webRoot: webRoot, bridge: bridge)
        let t0 = Date()
        let loaded = await ww.load()
        let loadMs = Int(Date().timeIntervalSince(t0) * 1000)

        // 1. Host
        let pid = ww.webContentPid
        let comm = pid > 0 ? shell("/bin/ps", ["-o", "comm=", "-p", "\(pid)"]) : ""
        check("host.webcontent", loaded && pid > 0 && comm.contains("WebContent") && !ww.window.isVisible, [
            "loaded": loaded, "loadMs": loadMs, "webContentPid": Int(pid), "webContentProcess": comm,
            "activationPolicy": NSApp.activationPolicy() == .prohibited ? "prohibited" : "\(NSApp.activationPolicy().rawValue)",
            "windowVisible": ww.window.isVisible, "appActive": NSApp.isActive,
            "bundleURL": Bundle.main.bundleURL.path, "bundleId": Bundle.main.bundleIdentifier ?? NSNull(),
            "localizedName": NSRunningApplication.current.localizedName ?? NSNull(),
            "executable": Bundle.main.executablePath ?? NSNull(), "webRoot": webRoot.path,
        ])
        let jsr = try? await ww.js("return [1 + 2, navigator.userAgent]") as? [Any]
        check("host.js", (jsr?.first as? Int) == 3, ["result": Log.plain(jsr)])

        // 2. Loading through the custom scheme, CSP from the response header
        let loc = try? await ww.js("return { href: location.href, origin: location.origin, secure: window.isSecureContext }") as? [String: Any]
        check("load.scheme", (loc?["href"] as? String) == "locket://app/index.html" && ww.scheme.served.contains("/app.js"), [
            "location": Log.plain(loc), "served": ww.scheme.served, "refused": ww.scheme.refused,
        ])

        // 5. React
        let rendered = await ww.waitFor("document.body.dataset.ready === 'true'")
        ww.webView.appearance = NSAppearance(named: .aqua)       // the Mac may be in dark mode
        _ = await ww.waitFor("!matchMedia('(prefers-color-scheme: dark)').matches")
        let page = try? await ww.js("""
            return { react: document.body.dataset.react ?? null,
                     projects: [...document.querySelectorAll('.projects li')].map(li => li.textContent),
                     header: document.querySelector('[data-testid=project-name]')?.textContent ?? null,
                     entries: [...document.querySelectorAll('.entries .name')].map(e => e.textContent) }
            """) as? [String: Any]
        var light: Any = NSNull()
        if let (w, h) = try? await ww.snapshot(to: snap("react-light.png")) { light = ["file": "react-light.png", "width": w, "height": h] }
        check("react.render", rendered && (page?["react"] as? String) == "19.2.9" && (page?["header"] as? String) == "api"
              && ((page?["projects"] as? [Any])?.count ?? 0) == 3 && !(light is NSNull),
              ["page": Log.plain(page), "snapshot": light])

        // 3. Bridge round trip: JS -> native (Promise) -> daemon socket -> native -> JS
        let rt = try? await ww.js("""
            const t0 = performance.now();
            const p = lsBridge.call({ v: 1, op: 'daemon', request: { type: 'status',
                        caller: { pid: 1, cwd: '/spoofed-by-page' }, auth: { passphrase: 'typed-into-the-page' } } });
            const isPromise = p instanceof Promise;
            const r = await p;
            const ms = performance.now() - t0;
            const t1 = performance.now();
            for (let i = 0; i < 50; i++) await lsBridge.call({ v: 1, op: 'daemon', request: { type: 'status' } });
            return { isPromise, ms, avgMs50: (performance.now() - t1) / 50, r };
            """) as? [String: Any]
        let resp = (rt?["r"] as? [String: Any])?["response"] as? [String: Any]
        let echo = resp?["echo"] as? [String: Any]
        let echoCaller = echo?["caller"] as? [String: Any]
        check("bridge.roundtrip", (rt?["isPromise"] as? Bool) == true && (resp?["type"] as? String) == "status", [
            "isPromise": Log.plain(rt?["isPromise"]), "firstMs": Log.plain(rt?["ms"]), "avgMs50": Log.plain(rt?["avgMs50"]),
            "daemonPid": Log.plain(resp?["pid"]),
        ])
        check("bridge.caller-is-native", (echoCaller?["pid"] as? Int) == Int(getpid()) && echo?["auth"] == nil
              && (echo?["v"] as? Int) == Bridge.daemonProtocol && (echoCaller?["cwd"] as? String) == "/", [
            "whatTheDaemonReceived": Log.plain(echo),
        ])

        // Bridge refusals: value-bearing or dangerous requests never leave native
        let ref = try? await ww.js("""
            const before = (await lsBridge.call({ v: 1, op: 'daemon', request: { type: 'status' } })).response.seen;
            const tries = [
              { v: 1, op: 'daemon', request: { type: 'get', project: 'api', env: 'prod', name: 'PSQL_URL' } },
              { v: 1, op: 'daemon', request: { type: 'export', project: 'api', env: 'prod' } },
              { v: 1, op: 'daemon', request: { type: 'set', project: 'api', env: 'prod', name: 'X', value: 'eA==' } },
              { v: 1, op: 'daemon', request: { type: 'setup', passphrase: 'x' } },
              { v: 1, op: 'daemon', request: { type: 'shutdown' } },
              { v: 1, op: 'nope' }, { v: 2, op: 'ready' }, 'a string', null,
            ];
            const out = [];
            for (const t of tries) { try { await lsBridge.call(t); out.push('RESOLVED'); } catch (e) { out.push(String(e.message)); } }
            let withheld = null;
            try { await lsBridge.call({ v: 1, op: 'daemon', request: { type: 'env_list' } }); withheld = 'RESOLVED'; }
            catch (e) { withheld = String(e.message); }
            const after = (await lsBridge.call({ v: 1, op: 'daemon', request: { type: 'status' } })).response.seen;
            const reached = {};
            for (const k of Object.keys(after)) if ((after[k] ?? 0) - (before[k] ?? 0) > 0 && k !== 'status') reached[k] = after[k] - (before[k] ?? 0);
            return { out, withheld, reached };
            """) as? [String: Any]
        let outs = ref?["out"] as? [String] ?? []
        let reached = ref?["reached"] as? [String: Any] ?? ["?": 1]
        check("bridge.refuses", outs.count == 9 && !outs.contains("RESOLVED")
              && ["get", "export", "set", "setup", "shutdown"].allSatisfy { reached[$0] == nil }, [
            "rejections": outs, "requestTypesThatReachedTheDaemon": reached,
        ])
        check("bridge.withholds-values", (ref?["withheld"] as? String)?.contains("withheld") == true, [
            "pageGot": Log.plain(ref?["withheld"]), "withheldByNative": bridge.withheld,
        ])

        // 3b. native -> JS push
        let pushResult = try? await bridge.push(["type": "select", "project": "billing"])
        let pushed = await ww.waitFor("document.querySelector('main')?.dataset.project === 'billing'")
        let afterPush = try? await ww.js("return document.querySelector('[data-testid=project-name]')?.textContent ?? null")
        var pushSnap: Any = NSNull()
        if pushed, let (w, h) = try? await ww.snapshot(to: snap("react-after-push-select-billing.png")) {
            pushSnap = ["file": "react-after-push-select-billing.png", "width": w, "height": h]
        }
        check("bridge.push", pushed && (afterPush as? String) == "billing", [
            "pushReturned": Log.plain(pushResult), "header": Log.plain(afterPush), "snapshot": pushSnap,
        ])
        _ = try? await bridge.push(["type": "select", "project": "api"])
        _ = await ww.waitFor("document.querySelector('main')?.dataset.project === 'api'")

        // 6/7. Reveal: the page clicks Reveal; the value goes daemon -> native view; the page gets no value
        _ = try? await ww.js("document.querySelector('[data-reveal=\"PSQL_URL\"]').click()")
        let revealDone = await ww.waitFor("document.querySelector('[data-testid=status]').textContent.includes('native popover')")
        let direct = try? await ww.js("""
            return JSON.stringify(await lsBridge.call({ v: 1, op: 'reveal', project: 'api', env: 'prod', name: 'STRIPE_KEY' }))
            """) as? String
        let html1 = (try? await ww.js("return document.documentElement.outerHTML") as? String) ?? ""
        let statusText = try? await ww.js("return document.querySelector('[data-testid=status]').textContent")
        check("reveal.native-only", revealDone && revealedNatively == ["PSQL_URL", "STRIPE_KEY"]
              && !(direct ?? fakeValue).contains("FAKE-VALUE") && !html1.contains("FAKE-VALUE"), [
            "pageStatus": Log.plain(statusText), "replyToPage": Log.plain(direct), "renderedNatively": revealedNatively,
            "snapshot": "native-reveal-popover.png", "domContainsValue": html1.contains("FAKE-VALUE"),
        ])

        // 6. Passphrase fallback + value entry, natively
        let setr = try? await ww.js("""
            return JSON.stringify(await lsBridge.call({ v: 1, op: 'setValue', project: 'api', env: 'prod', name: 'NEW_TOKEN' }))
            """) as? String
        let html2 = (try? await ww.js("return document.documentElement.outerHTML") as? String) ?? ""
        let setObj = setr.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
        let setResp = setObj?["response"] as? [String: Any]
        check("auth.native-passphrase-and-value", passphraseAsks.count == 1 && (setResp?["authReceived"] as? Bool) == true
              && (setResp?["valueBytes"] as? Int) == cannedNewValue.utf8.count
              && !(setr ?? "correct horse").contains("correct horse") && !(setr ?? "").contains("FAKE-NEW-VALUE")
              && !html2.contains("correct horse") && !html2.contains("FAKE-NEW-VALUE")
              && !editorFlags.isEmpty && editorFlags.values.allSatisfy { !$0 }, [
            "replyToPage": Log.plain(setr), "passphrasePrompts": passphraseAsks, "valueEditorFlags": editorFlags,
            "snapshots": ["native-passphrase-sheet.png", "native-value-editor.png"],
        ])

        // 2. CSP (header from the scheme handler)
        let csp = try? await ww.js("""
            const v = [];
            document.addEventListener('securitypolicyviolation', e => v.push(e.effectiveDirective + ' ' + e.blockedURI));
            let fetchBlocked = false;
            try { await fetch('https://example.invalid/x'); } catch (e) { fetchBlocked = true; }
            await new Promise(r => { const i = new Image(); i.onerror = r; i.onload = r; i.src = 'https://example.invalid/i.png'; setTimeout(r, 1500); });
            const s = document.createElement('script'); s.textContent = 'window.__injected = 1'; document.head.appendChild(s);
            const s2 = document.createElement('script'); s2.src = 'https://example.invalid/x.js'; document.head.appendChild(s2);
            let evalBlocked = false; try { eval('1'); } catch (e) { evalBlocked = true; }
            let fnBlocked = false; try { new Function('return 1')(); } catch (e) { fnBlocked = true; }
            let wsBlocked = false; try { new WebSocket('wss://example.invalid/'); } catch (e) { wsBlocked = true; }
            const f = document.createElement('iframe'); f.src = 'locket://app/index.html'; document.body.appendChild(f);
            await new Promise(r => setTimeout(r, 500));
            let frameLoaded = false; try { frameLoaded = !!(f.contentDocument && f.contentDocument.body && f.contentDocument.body.childElementCount); } catch (e) {}
            f.remove();
            return { violations: v, fetchBlocked, inlineRan: !!window.__inlineRan, injected: !!window.__injected,
                     evalBlocked, fnBlocked, wsBlocked, frameLoaded };
            """) as? [String: Any]
        let viol = (csp?["violations"] as? [String]) ?? []
        check("load.csp", (csp?["fetchBlocked"] as? Bool) == true && (csp?["inlineRan"] as? Bool) == false
              && (csp?["injected"] as? Bool) == false && (csp?["evalBlocked"] as? Bool) == true
              && (csp?["fnBlocked"] as? Bool) == true && (csp?["frameLoaded"] as? Bool) == false
              && viol.contains { $0.hasPrefix("connect-src") } && viol.contains { $0.hasPrefix("img-src") }, [
            "result": Log.plain(csp), "policy": AppSchemeHandler.csp,
        ])

        // 2. Navigation restricted to locket://app
        let nav = try? await ww.js("""
            const popup = window.open('https://example.invalid/popup');
            location.href = 'https://example.invalid/away';
            await new Promise(r => setTimeout(r, 300));
            location.href = 'file:///etc/hosts';
            await new Promise(r => setTimeout(r, 300));
            location.href = 'data:text/html,<h1>x</h1>';
            await new Promise(r => setTimeout(r, 300));
            const a = document.createElement('a'); a.href = 'https://example.invalid/link'; a.target = '_blank'; document.body.appendChild(a); a.click(); a.remove();
            await new Promise(r => setTimeout(r, 300));
            return { popup: popup === null ? null : 'window', href: location.href };
            """) as? [String: Any]
        let blocked = ww.blockedNavigations
        // file: from a non-file origin is refused by WebKit itself before the policy delegate; the page must not move.
        check("load.navigation-restricted", (nav?["href"] as? String) == "locket://app/index.html" && (nav?["popup"] is NSNull)
              && blocked.contains { $0.hasPrefix("https://example.invalid/away") } && blocked.contains { $0.hasPrefix("data:") }
              && blocked.contains { $0.hasPrefix("https://example.invalid/link") } && ww.blockedPopups.count == 1, [
            "page": Log.plain(nav), "blockedByPolicyDelegate": blocked, "blockedPopups": ww.blockedPopups,
            "fileURL": blocked.contains { $0.hasPrefix("file:") } ? "blocked by the policy delegate" : "refused by WebKit before the policy delegate (page did not move)",
        ])

        // 7. Hardening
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
            "menu": ["quit⌘Q": hasItem("q", "terminate:"), "close⌘W": hasItem("w", "performClose:"),
                     "copy⌘C": hasItem("c", "copy:"), "paste⌘V": hasItem("v", "paste:"), "selectAll⌘A": hasItem("a", "selectAll:")],
        ]
        check("hardening", (inspectable as? Bool) == false && !ww.webView.configuration.websiteDataStore.isPersistent
              && ww.webView.registeredDraggedTypes.isEmpty && probeMenu.items.isEmpty && !ww.window.isRestorable
              && !prefs.javaScriptCanOpenWindowsAutomatically && !prefs.isFraudulentWebsiteWarningEnabled
              && hasItem("q", "terminate:") && hasItem("w", "performClose:") && hasItem("c", "copy:") && hasItem("v", "paste:"), hard)

        // 2. No network port: the window process holds no TCP/UDP socket
        let me = Int(getpid())
        let inet = shell("/usr/sbin/lsof", ["-nP", "-a", "-p", "\(me)", "-i"])
        let unix = shell("/usr/sbin/lsof", ["-nP", "-a", "-p", "\(me)", "-U"])
        check("load.no-network-port", inet.isEmpty, [
            "lsof -i (window process)": inet.isEmpty ? "none" : inet,
            "unixSockets": unix.split(separator: "\n").count - (unix.isEmpty ? 0 : 1),
        ])

        // Dark appearance follows the window (prefers-color-scheme)
        ww.webView.appearance = NSAppearance(named: .darkAqua)
        let dark = await ww.waitFor("matchMedia('(prefers-color-scheme: dark)').matches")
        try? await Task.sleep(nanoseconds: 150_000_000)
        var darkSnap: Any = NSNull()
        if dark, let (w, h) = try? await ww.snapshot(to: snap("react-dark.png")) { darkSnap = ["file": "react-dark.png", "width": w, "height": h] }
        check("react.dark-appearance", dark && !(darkSnap is NSNull), ["snapshot": darkSnap])
        ww.webView.appearance = nil

        // Memory: this process + the WebKit processes that appeared for it
        let after = webkitProcesses()
        let ours = after.filter { !webkitBefore.contains($0.key) || $0.key == Int(pid) }
        let selfRss = Int(shell("/bin/ps", ["-o", "rss=", "-p", "\(me)"])) ?? -1
        /// phys_footprint as `footprint` prints it ("Footprint: 12 MB"); WebKit's XPC services usually need root.
        func footprint(_ pid: Int) -> String {
            let out = shell("/usr/bin/footprint", ["--noCategories", "\(pid)"])
            guard let r = out.range(of: "Footprint: ") else { return "unavailable (needs root)" }
            return String(out[r.upperBound...].prefix { $0 != "(" }).trimmingCharacters(in: .whitespaces)
        }
        let mem: [String: Any] = [
            "windowProcessRssKB": selfRss,
            "windowProcessFootprint": footprint(me),
            "webkitProcesses": ours.map { ["pid": $0.key, "rssKB": $0.value.rss, "name": ($0.value.comm as NSString).lastPathComponent,
                                           "footprint": footprint($0.key)] },
            "totalRssKB": selfRss + ours.values.reduce(0) { $0 + $1.rss },
            "note": "RSS counts shared framework pages in every process; footprint is the dirty memory the process owns",
        ]
        check("memory", selfRss > 0, mem)

        // 2. Comparison: the same page through loadFileURL (no response headers, file: origin)
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        let fileView = WKWebView(frame: NSRect(x: 0, y: 0, width: 600, height: 400), configuration: cfg)
        let waiter = LoadWaiter()
        fileView.navigationDelegate = waiter
        fileView.loadFileURL(webRoot.appendingPathComponent("index.html"), allowingReadAccessTo: webRoot)
        let fileLoaded = await waiter.wait()
        let fileInfo = try? await fileView.callAsyncJavaScript("""
            let fetchSameDir = 'ok';
            try { await fetch('app.css'); } catch (e) { fetchSameDir = 'blocked: ' + e.message; }
            return { href: location.href, origin: location.origin, inlineScriptRan: !!window.__inlineRan,
                     reactBooted: document.body.dataset.react ?? null, bridge: typeof window.lsBridge, fetchSameDir };
            """, arguments: [:], in: nil, contentWorld: .page) as? [String: Any]
        check("load.fileurl-comparison", fileLoaded, [
            "loadFileURL": Log.plain(fileInfo),
            "takeaway": "file: origin, CSP only via <meta>, no response headers; the inline probe ran",
        ])

        // 7. WebContent killed -> delegate reloads in a new process; the page state comes back from the daemon
        let oldPid = ww.webContentPid
        _ = try? await ww.js("document.body.dataset.ready = 'stale'")
        let tKill = Date()
        let killed = kill(oldPid, SIGKILL) == 0
        let back = await ww.waitFor("document.body.dataset.ready === 'true'", timeout: 10)
        let recoveryMs = Int(Date().timeIntervalSince(tKill) * 1000)
        let newPid = ww.webContentPid
        check("lifecycle.webcontent-killed-recovers", killed && back && newPid > 0 && newPid != oldPid && ww.contentProcessTerminations == 1, [
            "killedPid": Int(oldPid), "newPid": Int(newPid), "terminations": ww.contentProcessTerminations, "pageReadyAgain": back, "recoveryMs": recoveryMs,
        ])

        // 7. Cmd-W path: closing the last window quits the app (applicationShouldTerminateAfterLastWindowClosed)
        delegate.willTerminate = { [unowned self] in
            check("lifecycle.close-window-quits", true, ["via": "window.close() -> windowWillClose -> NSApp.terminate -> applicationWillTerminate"])
            Log.line(["summary": ["label": opts.label, "checks": checks, "failures": failures]])
            exit(failures == 0 ? 0 : 1)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [unowned self] in
            check("lifecycle.close-window-quits", false, ["message": "still running 3 s after the last window closed"])
            Log.line(["summary": ["label": opts.label, "checks": checks, "failures": failures]])
            exit(1)
        }
        ww.window.close()
    }
}

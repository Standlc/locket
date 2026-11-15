import AppKit
import WebKit

/// `serve`: the running window (ARCHITECTURE §15.1, §15.3). Holds window.lock, answers window.sock (`show` from the
/// CLI; `activate` from a second copy of the app; test hooks with --offscreen --test-hooks only), owns the bridge,
/// the agent link and the window state, and shows the window (never on screen with --offscreen).
@MainActor
final class Host {
    let opts: Options
    let paths: HomePaths
    let live: Bool
    var state: WindowState
    var selection: [String: Any] = ["kind": "last"]
    var link: AgentLink!
    var presenter: Presenter!
    var approval: Approval!
    var bridge: Bridge!
    var ww: WebWindow!
    private var observers: [NSObjectProtocol] = []
    private(set) var shows = 0

    init(opts: Options, paths: HomePaths) {
        self.opts = opts
        self.paths = paths
        self.live = !opts.offscreen
        state = WindowState.load(paths.windowState)
    }

    var bundlePath: String { HomePaths.realPath(Bundle.main.bundleURL.path) ?? Bundle.main.bundleURL.path }

    func start() {
        link = AgentLink(paths: paths, bundlePath: bundlePath, command: { [unowned self] in self.state.agentCommand })
        let development = opts.devURL.flatMap(DevelopmentOrigin.init)
        bridge = Bridge(link: link, development: development)
        ww = WebWindow(webRoot: opts.webRoot, bridge: bridge,
                       inspectable: (opts.inspectable || development != nil) && Bundle.main.bundleIdentifier?.hasSuffix(".dev") == true,
                       development: development)
        if live {
            presenter = LivePresenter(window: ww.window, webView: ww.webView)
        } else {
            let canned = CannedPresenter()
            canned.snapshots = opts.snapshots
            presenter = canned
        }
        approval = Approval(link: link, presenter: presenter, shield: ww.shield, live: live)
        bridge.presenter = presenter
        bridge.approval = approval
        ww.onReload = { [unowned self] in self.bridge.pageReloading() }

        link.onState = { [unowned self] up in
            if !up { self.bridge.sessionLocked() }
            self.bridge.push(["event": "agent", "state": up ? "up" : "down"])
        }
        approval.push = { [unowned self] e in self.bridge.push(e) }
        bridge.selection = { [unowned self] in self.resolvedSelection() }
        bridge.remember = { [unowned self] id in
            self.state.lastProjectId = id
            self.saveState()
        }
        bridge.onAuthenticate = { [unowned self] in
            // Startup's first page request may precede ww.load() completing. Show the native app before yielding
            // to system authentication. Offscreen tests only log this request and never activate a window.
            if self.live { NSApp.setActivationPolicy(.regular) }
            self.bringFront(activate: true)
        }
        InstanceServer.handler = { [unowned self] msg, peer in await self.handle(msg, peer: peer) }
        (NSApp.delegate as? AppDelegate)?.onReopen = { [unowned self] in self.bringFront(activate: false) }
        do {
            _ = try InstanceServer.start(paths)
            InstanceServer.boundPath = paths.windowSocket
        } catch { fail("window.sock: \(error)") }
        observeLocks()


        Task { @MainActor in
            let ok = await ww.load()
            if live {
                NSApp.setActivationPolicy(.regular)
                ww.window.center()
                ww.window.makeKeyAndOrderFront(nil)
                if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
            }
            Log.event("serving", ["pid": Int(getpid()), "socket": paths.windowSocket, "loaded": ok, "ppid": Int(getppid()),
                                  "live": live, "bundle": bundlePath, "bundleId": Bundle.main.bundleIdentifier ?? NSNull(),
                                  "name": NSRunningApplication.current.localizedName ?? NSNull()])
        }
    }

    func saveState() {
        do { try state.save(paths.windowState) } catch { Log.event("window_state_unsaved", ["why": "\(error)"]) }
    }

    /// `last` becomes the remembered project when there is one (the window shows what it showed last).
    func resolvedSelection() -> [String: Any] {
        if selection["kind"] as? String == "last", let id = state.lastProjectId { return ["kind": "project", "projectId": id] }
        return selection
    }

    func bringFront(activate: Bool) {
        guard live else {
            Log.event("activate", ["called": false, "reason": activate ? "show" : "reopen"])
            return
        }
        if ww.window.isMiniaturized { ww.window.deminiaturize(nil) }
        ww.window.makeKeyAndOrderFront(nil)
        if activate {
            // macOS 14+ treats this as a request; the CLI's `open -a` is what brings us forward (default home).
            if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
        }
        Log.event("activate", ["called": activate, "reason": activate ? "show" : "reopen"])
    }

    private func observeLocks() {
        let close: @Sendable (Notification) -> Void = { [weak self] n in
            let why = n.name.rawValue
            DispatchQueue.main.async { MainActor.assumeIsolated {
                self?.presenter.closeReveal(why)
                self?.bridge.endWindowSession()
            } }
        }
        observers.append(DistributedNotificationCenter.default().addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: nil, using: close))
        let ws = NSWorkspace.shared.notificationCenter
        observers.append(ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: nil, using: close))
        observers.append(ws.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: nil, using: close))
        observers.append(ws.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: nil, using: close))
    }

    // MARK: window.sock

    static func selection(_ v: Any?) -> [String: Any]? {
        guard let o = v as? [String: Any], let kind = o["kind"] as? String else { return nil }
        switch kind {
        case "project":
            guard let id = WindowState.validId(o["projectId"]) else { return nil }
            return ["kind": "project", "projectId": id]
        case "create":
            guard let name = J.string(o["name"], max: Validate.maxName), !name.isEmpty, let rule = try? Validate.rule(o["scope"]) else { return nil }
            return ["kind": "create", "name": name, "scope": rule]
        case "last":
            return ["kind": "last"]
        default:
            return nil
        }
    }

    func handle(_ msg: [String: Any]?, peer: pid_t) async -> [String: Any] {
        guard let msg, J.int(msg["v"]) == HostInfo.showVersion, let type = msg["type"] as? String else {
            return ["type": "error", "message": "expected {v: 1, type}"]
        }
        let hooks = opts.offscreen && opts.testHooks
        switch type {
        case "show":
            guard let sel = Self.selection(msg["selection"]) else { return ["type": "error", "message": "invalid selection"] }
            guard let cmd = WindowState.validCommand(msg["agentCommand"]) else { return ["type": "error", "message": "invalid agentCommand"] }
            shows += 1
            if cmd != state.agentCommand {
                state.agentCommand = cmd
                saveState()
            }
            selection = sel
            bridge.push(["event": "select", "selection": resolvedSelection()])
            // The CLI runs `open -a` afterwards for the default home; for another home nobody does, so ask ourselves.
            bringFront(activate: !paths.isDefault)
            Log.event("show", ["peerPid": Int(peer), "kind": sel["kind"] as? String ?? "?"])
            return ["type": "ok", "pid": Int(getpid())]
        case "activate":
            bringFront(activate: true)
            return ["type": "ok", "pid": Int(getpid())]
        case "dev-status" where opts.devURL != nil:
            return ["type": "dev-status", "pid": Int(getpid()), "url": opts.devURL ?? ""]
        case "dev-quit" where opts.devURL != nil:
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { NSApp.terminate(nil) }
            return ["type": "ok", "pid": Int(getpid())]
        case "import_file" where hooks:
            guard let canned = presenter as? CannedPresenter else { return ["type": "error", "message": "test presenter unavailable"] }
            if msg["path"] is NSNull { canned.importFile = nil }
            else if let path = J.string(msg["path"], max: Validate.maxPath), path.hasPrefix("/"), !path.contains("\u{0}") {
                canned.importFile = path
            } else { return ["type": "error", "message": "path must be absolute or null"] }
            return ["type": "ok"]
        case "state" where hooks:
            let page = try? await ww.js("""
                const m = document.querySelector('main');
                return { view: m?.dataset.view ?? null,
                         project: document.querySelector('[data-testid=project-pane]')?.dataset.project ?? null,
                         draft: document.querySelector('[data-testid=draft-entry] .project-name')?.textContent ?? null,
                         title: document.querySelector('.pane h1, .hero h1')?.textContent ?? null,
                         agentDown: !!document.querySelector('[data-testid=agent-down]'),
                         agentDownText: document.querySelector('[data-testid=agent-down]')?.textContent ?? null,
                         approval: !!document.querySelector('[data-testid=approval]') }
                """)
            return ["type": "state", "page": Log.plain(page), "windowVisible": ww.window.isVisible, "appActive": NSApp.isActive,
                    "activationPolicy": NSApp.activationPolicy().rawValue, "ppid": Int(getppid()), "shows": shows,
                    "agentUp": link.up.map { $0 as Any } ?? NSNull(), "agentStarts": link.startsAttempted,
                    "windowState": ["lastProjectId": state.lastProjectId as Any? ?? NSNull(), "agentCommand": state.agentCommand]]
        case "snapshot" where hooks:
            guard let out = msg["out"] as? String, let dir = opts.snapshots, out.hasPrefix(dir + "/"), out.hasSuffix(".png"),
                  !out.contains("/../") else {
                return ["type": "error", "message": "snapshot path must be inside --snapshots"]
            }
            if let dark = J.bool(msg["dark"]) { ww.webView.appearance = NSAppearance(named: dark ? .darkAqua : .aqua) }
            try? await Task.sleep(nanoseconds: 250_000_000)
            do {
                let (w, h) = try await ww.snapshot(to: out)
                return ["type": "snapshot", "out": out, "width": w, "height": h]
            } catch { return ["type": "error", "message": "\(error)"] }
        case "eval" where hooks:
            guard let src = J.string(msg["js"], max: 64 * 1024) else { return ["type": "error", "message": "js"] }
            do { return ["type": "eval", "result": Log.plain(try await ww.js(src))] } catch { return ["type": "error", "message": "\(error)"] }
        case "quit" where hooks:
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { NSApp.terminate(nil) }
            return ["type": "ok", "pid": Int(getpid())]
        default:
            return ["type": "error", "message": "unknown message type"]
        }
    }
}

/// Before NSApplication runs: when another process holds window.lock, hand over (`activate`) and exit before any UI.
func handOffIfRunning(_ paths: HomePaths) -> Int32 {
    let fd: Int32?
    do { fd = try SingleInstance.acquire(paths) } catch { fail("\(error)") }
    if let fd { return fd }
    let deadline = Date().addingTimeInterval(3)
    while true {
        do {
            let reply = try SingleInstance.send(paths, ["v": HostInfo.showVersion, "type": "activate"])
            Log.event("handed_off", ["reply": reply])
            exit(0)
        } catch let e as SocketError where e.isNotListening && Date() < deadline {
            usleep(50_000)                  // the instance holds the lock but has not bound yet
        } catch {
            fail("another window holds \(paths.windowLock) but does not answer: \(error)", code: 3)
        }
    }
}

func fail(_ message: String, code: Int32 = 2) -> Never {
    Log.line(["type": "error", "message": message])
    Log.diag(message)
    exit(code)
}

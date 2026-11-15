import AppKit
import WebKit

struct Options {
    var mode = "serve"
    var home: String?
    var web: String?
    var snapshots: String?
    var testHooks = false
    var visible = false
    var activateSelf = false
    var project: String?
    var cwd: String?
    var label = "bare"
    var inspectable = false
    var rest: [String] = []

    static func parse(_ args: [String]) -> Options {
        var o = Options()
        var i = 0
        var positional: [String] = []
        func value() -> String? {
            i += 1
            return i < args.count ? args[i] : nil
        }
        while i < args.count {
            let a = args[i]
            switch a {
            case "--home": o.home = value()
            case "--web": o.web = value()
            case "--snapshots": o.snapshots = value()
            case "--project": o.project = value()
            case "--cwd": o.cwd = value()
            case "--label": o.label = value() ?? o.label
            case "--test-hooks": o.testHooks = true
            case "--visible": o.visible = true
            case "--activate-self": o.activateSelf = true
            case "--inspectable": o.inspectable = true
            default:
                if a.hasPrefix("-psn_") { break }       // old LaunchServices process serial number
                positional.append(a)
            }
            i += 1
        }
        if let m = positional.first { o.mode = m }
        o.rest = Array(positional.dropFirst())
        // Never default to the real state directory: the spike needs an explicit home.
        if o.home == nil, let env = ProcessInfo.processInfo.environment["LOAD_SECRETS_HOME"], !env.isEmpty { o.home = env }
        return o
    }

    var webRoot: URL {
        if let web { return URL(fileURLWithPath: web) }
        // .app: Contents/Resources/web. Unbundled: <executable dir>/web (Bundle.main.resourceURL is that dir).
        return (Bundle.main.resourceURL ?? URL(fileURLWithPath: ".")).appendingPathComponent("web")
    }
}

func fail(_ message: String, code: Int32 = 2) -> Never {
    Log.line(["type": "error", "message": message])
    exit(code)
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

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var start: (@MainActor () -> Void)?
    var willTerminate: (@MainActor () -> Void)?
    var onReopen: (@MainActor () -> Void)?
    private(set) var reopenCount = 0

    func applicationDidFinishLaunching(_ notification: Notification) { start?() }
    /// "Closing the window quits it" (docs/v2-decisions.md §5).
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
    /// `open -a` on the running app (LaunchServices "reopen"): the production activation path.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        reopenCount += 1
        Log.event("reopen", ["hasVisibleWindows": flag, "count": reopenCount])
        onReopen?()
        return false
    }
    func applicationDidBecomeActive(_ notification: Notification) { Log.event("did_become_active") }
    func applicationWillTerminate(_ notification: Notification) {
        InstanceServer.cleanup()
        willTerminate?()
    }
}

@MainActor
enum MainMenu {
    static func build(appName: String) -> NSMenu {
        let main = NSMenu()
        func sub(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let m = NSMenu(title: title)
            items.forEach(m.addItem)
            holder.submenu = m
            main.addItem(holder)
        }
        func item(_ t: String, _ a: String, _ k: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let i = NSMenuItem(title: t, action: Selector((a)), keyEquivalent: k)
            i.keyEquivalentModifierMask = mods
            return i
        }
        sub(appName, [
            item("About \(appName)", "orderFrontStandardAboutPanel:", ""),
            .separator(),
            item("Hide \(appName)", "hide:", "h"),
            item("Hide Others", "hideOtherApplications:", "h", [.command, .option]),
            item("Show All", "unhideAllApplications:", ""),
            .separator(),
            item("Quit \(appName)", "terminate:", "q"),
        ])
        // Without an Edit menu, Cmd-C / Cmd-V / Cmd-A do nothing in text fields of a programmatic app.
        sub("Edit", [
            item("Undo", "undo:", "z"), item("Redo", "redo:", "Z", [.command, .shift]), .separator(),
            item("Cut", "cut:", "x"), item("Copy", "copy:", "c"), item("Paste", "paste:", "v"),
            item("Select All", "selectAll:", "a"),
        ])
        sub("Window", [item("Minimize", "performMiniaturize:", "m"), item("Close", "performClose:", "w")])
        return main
    }

    static func describe(_ menu: NSMenu?) -> [[String: String]] {
        (menu?.items ?? []).flatMap { top in
            (top.submenu?.items ?? []).filter { !$0.isSeparatorItem }.map {
                ["menu": top.title, "title": $0.title, "key": $0.keyEquivalent,
                 "action": $0.action.map { NSStringFromSelector($0) } ?? ""]
            }
        }
    }
}

/// `serve`: the running window. Holds window.lock, listens on window.sock, shows the UI (offscreen unless --visible).
@MainActor
final class ServeMode {
    let opts: Options
    let home: String
    var ww: WebWindow!
    var bridge: Bridge!
    var live: LivePresenters?
    var lockFd: Int32 = -1

    init(opts: Options, home: String) {
        self.opts = opts
        self.home = home
    }

    func context() -> [String: Any] {
        ["cwd": opts.cwd ?? FileManager.default.currentDirectoryPath, "repo": NSNull(), "project": opts.project ?? NSNull()]
    }

    /// Before NSApplication runs: a second copy hands its selection to the instance and exits (no window, no Dock).
    func handOffIfRunning() {
        let fd: Int32?
        do { fd = try SingleInstance.acquire(home: home) } catch { fail("\(error)") }
        if let fd { lockFd = fd; return }
        let deadline = Date().addingTimeInterval(3)
        while true {
            do {
                let reply = try SingleInstance.sendShow(home: home, context: context())
                Log.event("handed_off", ["reply": reply])
                exit(0)
            } catch let e as SocketError where e.isNotListening && Date() < deadline {
                usleep(50_000)                  // the instance holds the lock but has not bound yet
            } catch {
                fail("instance busy but unreachable: \(error)", code: 3)
            }
        }
    }

    func start() {
        bridge = Bridge(socketPath: home + "/agent.sock")
        ww = WebWindow(webRoot: opts.webRoot, bridge: bridge, inspectable: opts.inspectable)
        if opts.visible {
            let presenters = LivePresenters(window: ww.window, webView: ww.webView)
            live = presenters
            bridge.askPassphrase = { reason in await presenters.askPassphrase(reason: reason) }
            bridge.askValue = { name in await presenters.askValue(name: name) }
            bridge.presentReveal = { name, value, anchor in presenters.reveal(name: name, value: value, anchor: anchor, seconds: 30) }
        }
        InstanceServer.handler = { [unowned self] msg, peer in await self.handle(msg, peer: peer) }
        // LaunchServices activated us (`open -a` on the running app): bring the window back, deminiaturized.
        (NSApp.delegate as? AppDelegate)?.onReopen = { [unowned self] in
            if self.opts.visible { self.ww.window.makeKeyAndOrderFront(nil) }
        }
        do {
            _ = try InstanceServer.start(home: home)
            InstanceServer.boundPath = SingleInstance.socketPath(home)
        } catch { fail("window.sock: \(error)") }

        Task { @MainActor in
            self.bridge.selection = await self.selection(for: self.context())
            let ok = await ww.load()
            if opts.visible {
                NSApp.setActivationPolicy(.regular)
                ww.window.center()
                ww.window.makeKeyAndOrderFront(nil)
                activate(reason: "launch")
            }
            Log.event("serving", ["pid": Int(getpid()), "socket": SingleInstance.socketPath(home), "loaded": ok,
                                  "ppid": Int(getppid()), "visible": opts.visible,
                                  "bundle": Bundle.main.bundleURL.path, "bundleId": Bundle.main.bundleIdentifier ?? NSNull(),
                                  "name": NSRunningApplication.current.localizedName ?? NSNull()])
        }
    }

    /// The selection for a CLI context: --project wins; otherwise the daemon resolves the cwd (fake: by basename).
    func selection(for context: [String: Any]) async -> [String: Any]? {
        if let p = context["project"] as? String, !p.isEmpty { return ["project": p] }
        guard let cwd = context["cwd"] as? String else { return nil }
        let r = await bridge.relay(["type": "resolve", "for": ["cwd": cwd, "repo": context["repo"] ?? NSNull()]])
        guard case .success(let res) = r, res["type"] as? String == "resolved" else { return nil }
        if let p = res["project"] as? String { return ["project": p] }
        if let c = res["create"] as? [String: Any] { return ["create": c] }
        return nil                                         // keep the last viewed project
    }

    func activate(reason: String) {
        let called = opts.visible && (opts.activateSelf || reason == "launch")
        if called {
            if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
            ww.window.makeKeyAndOrderFront(nil)
        }
        Log.event("activate", ["reason": reason, "called": called,
                               "api": "NSApp.activate() + window.makeKeyAndOrderFront", "isActiveBefore": NSApp.isActive])
    }

    func handle(_ msg: [String: Any]?, peer: pid_t) async -> [String: Any] {
        guard let msg, (msg["v"] as? Int) == 1, let type = msg["type"] as? String else {
            return ["type": "error", "code": "bad_request"]
        }
        switch type {
        case "show":
            let ctx = msg["context"] as? [String: Any] ?? [:]
            let sel = await selection(for: ctx)
            var pushed: Any? = nil
            if let sel {
                var m = sel
                m["type"] = "select"
                pushed = try? await bridge.push(m)
                if let p = sel["project"] as? String {
                    _ = await ww.waitFor("document.querySelector('main')?.dataset.project === p", ["p": p])
                }
            }
            activate(reason: "show")
            let shown = try? await ww.js("return document.querySelector('main')?.dataset.project ?? null")
            Log.event("show", ["peerPid": Int(peer), "context": ctx, "selection": sel ?? NSNull()])
            return ["type": "ok", "pid": Int(getpid()), "peerPid": Int(peer), "selection": sel ?? NSNull(),
                    "pushed": Log.plain(pushed), "selectedInPage": Log.plain(shown),
                    "activation": ["requested": true, "called": opts.visible && opts.activateSelf]]
        case "state" where opts.testHooks:
            let r = try? await ww.js("""
                return { project: document.querySelector('main')?.dataset.project ?? null,
                         pushes: Number(document.querySelector('main')?.dataset.pushes ?? 0),
                         create: document.querySelector('.head h1')?.textContent ?? null }
                """)
            return ["type": "state", "page": Log.plain(r), "windowVisible": ww.window.isVisible, "appActive": NSApp.isActive,
                    "activationPolicy": NSApp.activationPolicy().rawValue, "ppid": Int(getppid()),
                    "webContentPid": Int(ww.webContentPid)]
        case "snapshot" where opts.testHooks:
            guard let out = msg["out"] as? String, let dir = opts.snapshots, out.hasPrefix(dir + "/"), out.hasSuffix(".png") else {
                return ["type": "error", "code": "bad_request"]
            }
            do {
                let (w, h) = try await ww.snapshot(to: out)
                return ["type": "snapshot", "out": out, "width": w, "height": h]
            } catch { return ["type": "error", "code": "snapshot_failed", "message": "\(error)"] }
        case "quit" where opts.testHooks:
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { NSApp.terminate(nil) }
            return ["type": "ok"]
        default:
            return ["type": "error", "code": "unknown_type"]
        }
    }
}

/// `show`: the client side only (what the CLI does), in Swift. Exit 3 when no instance answers.
func runShowClient(_ opts: Options, home: String) -> Never {
    let ctx: [String: Any] = ["cwd": opts.cwd ?? FileManager.default.currentDirectoryPath, "repo": NSNull(),
                              "project": opts.project ?? NSNull()]
    do {
        let reply = try SingleInstance.sendShow(home: home, context: ctx)
        Log.line(["type": "shown", "reply": reply])
        exit(0)
    } catch let e as SocketError where e.isNotListening {
        Log.line(["type": "not_running", "hint": "the CLI would now launch the app (open -a ...)"])
        exit(3)
    } catch {
        fail("\(error)")
    }
}

/// `make-icon <out.png>`: a 1024 px placeholder icon for the bundle (build.sh turns it into AppIcon.icns).
@MainActor
func makeIcon(_ out: String) -> Never {
    let size = 1024
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                                     samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                     bytesPerRow: 0, bitsPerPixel: 0) else { fail("bitmap") }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let r = NSRect(x: 100, y: 100, width: 824, height: 824)
    NSGradient(starting: NSColor(calibratedRed: 0.20, green: 0.45, blue: 0.95, alpha: 1),
               ending: NSColor(calibratedRed: 0.10, green: 0.20, blue: 0.55, alpha: 1))!
        .draw(in: NSBezierPath(roundedRect: r, xRadius: 185, yRadius: 185), angle: -90)
    if let sym = NSImage(systemSymbolName: "key.fill", accessibilityDescription: nil)?
        .withSymbolConfiguration(.init(pointSize: 480, weight: .semibold)) {
        let tinted = NSImage(size: sym.size, flipped: false) { rect in
            sym.draw(in: rect)
            NSColor.white.set()
            rect.fill(using: .sourceAtop)
            return true
        }
        let s = tinted.size
        tinted.draw(in: NSRect(x: (1024 - s.width) / 2, y: (1024 - s.height) / 2, width: s.width, height: s.height))
    }
    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { fail("png") }
    do { try png.write(to: URL(fileURLWithPath: out)) } catch { fail("\(error)") }
    exit(0)
}

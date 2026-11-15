import AppKit

// load-secrets-window: the `Load Secrets.app` host (ARCHITECTURE §15).
//   [serve] [--home H]        the window. `secrets` launches it with `open -a … --args --home H`; a Dock or Spotlight
//                             launch has no arguments and uses the default home. Single instance per home.
//   serve --home H --offscreen [--test-hooks] [--web W] [--snapshots D]
//                             never on screen, never activates, canned answers for the native sheets (test.sh only)
//   selftest --home H --snapshots D [--web W] [--label L]    the in-process WebView checks (test.sh), offscreen
//   version | make-icon <out.png>
// Test modes are refused for the default home: they would answer native sheets with fixed input.

signal(SIGPIPE, SIG_IGN)
let opts = Options.parse(Array(CommandLine.arguments.dropFirst()))

// Registration domain only (never written to disk): no window restoration, ever.
UserDefaults.standard.register(defaults: ["NSQuitAlwaysKeepsWindows": false, "ApplePersistenceIgnoreState": true])

switch opts.mode {
case "version":
    Log.line(["type": "version", "version": HostInfo.version, "bundle": Bundle.main.bundleURL.path,
              "bundleId": Bundle.main.bundleIdentifier ?? NSNull(), "executable": Bundle.main.executablePath ?? NSNull()])
    exit(0)
case "make-icon":
    guard let out = opts.rest.first else { fail("make-icon <out.png>") }
    makeIcon(out)
case "serve", "selftest":
    break
default:
    fail("unknown mode \(opts.mode)")
}

if opts.isTestMode {
    guard let h = opts.home else { fail("test modes need --home") }
    let real = HomePaths.realPath(h) ?? h
    let def = HomePaths.realPath(HomePaths.defaultHome) ?? HomePaths.defaultHome
    guard real != def else { fail("test modes are refused for the default home") }
    if opts.mode == "serve" && !opts.offscreen { fail("--test-hooks and --web need --offscreen") }
}
if opts.inspectable && Bundle.main.bundleIdentifier?.hasSuffix(".dev") != true { fail("--inspectable is for the dev build only") }

if let raw = opts.devURL {
    guard Bundle.main.bundleIdentifier == "com.load-secrets.window.dev" else { fail("--dev-url is for the dev build only") }
    guard opts.mode == "serve", opts.web == nil, DevelopmentOrigin(raw) != nil else {
        fail("--dev-url must be http://127.0.0.1:<port>/dev.html (serve only, without --web)")
    }
    guard let home = opts.home, !HomePaths(home: home).isDefault else {
        fail("--dev-url requires a separate --home; the default vault is refused")
    }
}

let paths: HomePaths
do { paths = try HomePaths.prepare(opts.home ?? HomePaths.defaultHome) } catch { fail("home: \(error)") }

var keepAlive: [AnyObject] = []
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate

if opts.mode == "serve" {
    let lockFd = handOffIfRunning(paths)          // a second copy exits here, before any UI exists
    let host = Host(opts: opts, paths: paths)
    keepAlive.append(host)
    _ = lockFd                                    // held (O_CLOEXEC) until the process exits
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler {
            MainActor.assumeIsolated { InstanceServer.cleanup() }
            exit(0)
        }
        src.resume()
        keepAlive.append(src)
    }
    delegate.start = { host.start() }
    // Offscreen: no Dock icon, no menu bar, cannot activate. Live: a regular app (Dock, menu bar, Cmd-Tab).
    app.setActivationPolicy(opts.offscreen ? .prohibited : .regular)
} else {
    let test = SelfTest(opts: opts, paths: paths, delegate: delegate)
    keepAlive.append(test)
    delegate.start = { test.run() }
    app.setActivationPolicy(.prohibited)
}

app.mainMenu = MainMenu.build(appName: "Load Secrets")
withExtendedLifetime(keepAlive) { app.run() }

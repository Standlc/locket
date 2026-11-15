import AppKit

// ls-window-spike: feasibility spike for the load-secrets v2 window (native/spike-window/README.md).
//   selftest --home H --snapshots D [--web W] [--label L]   every automated WebView check, offscreen, then quits
//   serve    --home H [--web W] [--project P] [--cwd C] [--test-hooks] [--snapshots D] [--visible] [--activate-self]
//            the window: single instance per H (window.lock + window.sock); offscreen unless --visible (MANUAL.md)
//   show     --home H [--project P] [--cwd C]               client only: what a second `secrets` does
//   make-icon <out.png> | version

signal(SIGPIPE, SIG_IGN)
let opts = Options.parse(Array(CommandLine.arguments.dropFirst()))

// Registration domain only (never written to disk): no window restoration, ever.
UserDefaults.standard.register(defaults: ["NSQuitAlwaysKeepsWindows": false, "ApplePersistenceIgnoreState": true])

switch opts.mode {
case "version":
    Log.line(["type": "version", "bundle": Bundle.main.bundleURL.path, "bundleId": Bundle.main.bundleIdentifier ?? NSNull(),
              "executable": Bundle.main.executablePath ?? NSNull()])
    exit(0)
case "make-icon":
    guard let out = opts.rest.first else { fail("make-icon <out.png>") }
    makeIcon(out)
case "show", "selftest", "serve":
    break
default:
    fail("unknown mode \(opts.mode)")
}

guard let home = opts.home, home.hasPrefix("/") else {
    fail("--home <absolute dir> or LOAD_SECRETS_HOME is required (the spike never uses the real state directory)")
}
var st = stat()
guard stat(home, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == getuid(), (st.st_mode & 0o077) == 0 else {
    fail("\(home) must be an existing directory owned by you with mode 0700")
}
if opts.mode == "show" { runShowClient(opts, home: home) }

var keepAlive: [AnyObject] = []
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate

if opts.mode == "serve" {
    let serve = ServeMode(opts: opts, home: home)
    serve.handOffIfRunning()              // a second copy exits here, before any UI exists
    keepAlive.append(serve)
    for sig in [SIGTERM, SIGINT] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler {
            MainActor.assumeIsolated { InstanceServer.cleanup() }
            exit(0)
        }
        src.resume()
        keepAlive.append(src)
    }
    delegate.start = { serve.start() }
} else {
    let test = SelfTest(opts: opts, home: home, delegate: delegate)
    keepAlive.append(test)
    delegate.start = { test.run() }
}

// Automated runs: .prohibited (no Dock icon, no menu bar, cannot activate). --visible switches to .regular later.
app.setActivationPolicy(.prohibited)
app.mainMenu = MainMenu.build(appName: "Load Secrets")
withExtendedLifetime(keepAlive) { app.run() }

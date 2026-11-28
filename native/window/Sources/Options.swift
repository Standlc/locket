import AppKit
import Foundation

enum HostInfo {
    /// Must equal Info.plist, both npm packages and the root package.json (build.sh refuses a mismatch).
    static let version = "0.5.0"
    /// The agent's wire protocol (src/protocol.ts PROTOCOL_VERSION).
    static let protocolVersion = 2
    /// WindowShow / host-to-host messages on window.sock.
    static let showVersion = 1
    static let helperBundleId = "com.locket.helper"
}

/// Command line. LaunchServices passes `--args --home H` on a first launch only; a Dock launch has no arguments and
/// uses the default home. Test switches are refused for the default home (they would answer sheets with canned input).
struct Options {
    var mode = "serve"
    var home: String?
    /// selftest / --offscreen only: serve the UI from this directory instead of the sealed Resources/web.
    var web: String?
    var snapshots: String?
    var label = "bundle"
    /// Never on screen, never activates, canned answers for the native sheets (native/window/test.sh).
    var offscreen = false
    /// window.sock also accepts `state`, `snapshot`, `eval` and `quit` (with --offscreen only).
    var testHooks = false
    /// Web Inspector for MANUAL M12 (dev bundle only).
    var inspectable = false
    /// Explicit Vite entry, only in the .dev bundle and never on the default vault.
    var devURL: String?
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
            case "--label": o.label = value() ?? o.label
            case "--offscreen": o.offscreen = true
            case "--test-hooks": o.testHooks = true
            case "--inspectable": o.inspectable = true
            case "--dev-url": o.devURL = value() ?? ""
            default:
                if a.hasPrefix("-psn_") { break }       // old LaunchServices process serial number
                if a.hasPrefix("-") && !a.hasPrefix("--") { i += 1; break }   // AppKit argument domain (-NSFoo value)
                positional.append(a)
            }
            i += 1
        }
        if let m = positional.first { o.mode = m }
        o.rest = Array(positional.dropFirst())
        return o
    }

    var isTestMode: Bool { mode == "selftest" || offscreen || testHooks || web != nil }

    var webRoot: URL {
        if let web, isTestMode { return URL(fileURLWithPath: web) }
        return (Bundle.main.resourceURL ?? URL(fileURLWithPath: "/nonexistent")).appendingPathComponent("web")
    }
}

/// Every state path under one home (src/paths.ts pathsFor).
struct HomePaths: Sendable {
    let home: String
    var agentSocket: String { home + "/agent.sock" }
    var windowSocket: String { home + "/window.sock" }
    var windowLock: String { home + "/window.lock" }
    var windowState: String { home + "/window.json" }
    var agentLog: String { home + "/agent.log" }

    /// `~/Library/Application Support/locket` (src/paths.ts homeDir without LOCKET_HOME), with `~` as
    /// Node's os.homedir() reads it: $HOME when it is an absolute path, else the user's home directory.
    static var support: String {
        let env = ProcessInfo.processInfo.environment["HOME"] ?? ""
        let home = env.hasPrefix("/") ? env : NSHomeDirectory()
        return home + "/Library/Application Support"
    }

    static var defaultHome: String {
        let current = support + "/locket"
        let legacy = support + "/load-secrets"
        if FileManager.default.fileExists(atPath: current + "/vault.json") || !FileManager.default.fileExists(atPath: legacy) { return current }
        return legacy
    }

    static func realPath(_ p: String) -> String? {
        guard let r = Darwin.realpath(p, nil) else { return nil }
        defer { free(r) }
        return String(cString: r)
    }

    var isDefault: Bool {
        let target = HomePaths.realPath(home) ?? home
        return ["locket", "load-secrets"].contains { name in
            let candidate = HomePaths.support + "/" + name
            return (HomePaths.realPath(candidate) ?? candidate) == target
        }
    }

    /// Creates the home (0700) when missing, then requires a directory owned by this user with no group or other
    /// access (chmod 0700 when it is ours), as the CLI's ensureHome does. Returns the real path.
    static func prepare(_ raw: String) throws -> HomePaths {
        guard raw.hasPrefix("/") else { throw SocketError(op: "--home must be absolute", code: EINVAL) }
        if mkdir(raw, 0o700) != 0 && errno != EEXIST {
            // A missing parent (the default home's Application Support exists on every Mac).
            try FileManager.default.createDirectory(atPath: raw, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        }
        guard let real = realPath(raw) else { throw SocketError(op: "home", code: errno) }
        var st = stat()
        guard stat(real, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { throw SocketError(op: "home is not a directory", code: ENOTDIR) }
        guard st.st_uid == getuid() else { throw SocketError(op: "home is owned by another user", code: EPERM) }
        if (st.st_mode & 0o077) != 0 { chmod(real, 0o700) }
        return HomePaths(home: real)
    }
}

/// Strict JSON readers for bodies WebKit or the agent handed us (NSNumber is both a Bool and a number there).
enum J {
    static func isBool(_ v: Any?) -> Bool {
        guard let n = v as? NSNumber else { return false }
        return CFGetTypeID(n) == CFBooleanGetTypeID()
    }
    static func bool(_ v: Any?) -> Bool? { isBool(v) ? (v as? NSNumber)?.boolValue : nil }
    static func number(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber, !isBool(n) else { return nil }
        let d = n.doubleValue
        return d.isFinite ? d : nil
    }
    static func int(_ v: Any?) -> Int? {
        guard let d = number(v), d == d.rounded(), abs(d) < 9_007_199_254_740_992 else { return nil }
        return Int(d)
    }
    static func string(_ v: Any?, max: Int) -> String? {
        guard let s = v as? String, s.utf16.count <= max else { return nil }
        return s
    }
    static func parse(_ data: Data) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    static func encode(_ object: [String: Any]) -> Data? {
        guard JSONSerialization.isValidJSONObject(object) else { return nil }
        return try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
    }
}

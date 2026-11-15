import Darwin
import Foundation

/// The `se-agree` launcher check (ARCHITECTURE §12.1), run before anything else: before the request is read, the key
/// blob loaded or any UI shown. The helper reads its parent with the same kernel calls as `peer` and requires:
///
/// - the parent's uniqueid equals the helper's own puniqueid: it is the process that started the helper, not a
///   successor that inherited the pid or a process that adopted it;
/// - the parent runs as this user, and its environment is readable and has no `NODE_OPTIONS` and no `DYLD_*`
///   variable (both inject code into node; the agent always runs with the allow-listed helperEnv());
/// - its argv is exactly `NODE ENTRY` where ENTRY is absolute and its realpath is the agent entry of the helper's own
///   installation, derived from the helper's own realpath (never from input):
///     `<root>/node_modules/@load-secrets/darwin-<arch>/bin/` → `<root>/dist/agent/main.js`, or hoisted
///     `<prefix>/node_modules/@load-secrets/darwin-<arch>/bin/` → `<prefix>/node_modules/load-secrets/dist/agent/main.js`;
///     the dev build `<repo>/native/helper/bin/` → `<repo>/dist/agent/main.js`, or `NODE --import LOADER
///     <repo>/src/agent/main.ts` where LOADER (a path or a file: URL) is `<repo>/node_modules/tsx/dist/loader.mjs`
///     (what src/agent/client.ts spawns; the only accepted flags, dev only);
/// - the parent is still the same process image (uniqueid and pidversion) after its arguments were read.
///
/// This keeps other code from using *our* helper to put a convincing panel in front of a Touch ID whose result
/// unlocks the vault. It is not a wall: the key blob in the vault file is usable by any process of this user, so code
/// that brings its own binary can show its own panel (SPEC "Threat model").
enum LauncherCheck {
    struct Outcome {
        let ok: Bool
        let why: String?
    }

    #if arch(arm64)
    static let packageDir = "darwin-arm64"
    #else
    static let packageDir = "darwin-x64"
    #endif

    /// The command lines the parent may have: `NODE <one of js>`, or (dev build) `NODE --import <loader> <ts>`.
    struct Entries: Equatable {
        var js: [String]
        var ts: String?
        var loader: String?
    }

    /// Derived from the helper's real path only.
    static func entries(forHelperAt helper: String) -> Entries? {
        let bin = (helper as NSString).deletingLastPathComponent
        let package = "/node_modules/@load-secrets/\(packageDir)/bin"
        if bin.hasSuffix(package) {
            let root = String(bin.dropLast(package.count))
            return Entries(js: [root + "/dist/agent/main.js", root + "/node_modules/load-secrets/dist/agent/main.js"],
                           ts: nil, loader: nil)
        }
        let dev = "/native/helper/bin"
        if bin.hasSuffix(dev) {
            let repo = String(bin.dropLast(dev.count))
            return Entries(js: [repo + "/dist/agent/main.js"], ts: repo + "/src/agent/main.ts",
                           loader: repo + "/node_modules/tsx/dist/loader.mjs")
        }
        return nil
    }

    private static func refuse(_ why: String) -> Outcome { Outcome(ok: false, why: why) }

    static func run() -> Outcome {
        let me: PeerIdentity.Info
        do { me = try PeerIdentity.info(getpid()) } catch { return refuse("cannot read the helper's own process") }
        guard me.ppid > 1 else { return refuse("the process that started the helper has exited") }
        let parent: PeerIdentity.Info
        do { parent = try PeerIdentity.info(me.ppid) } catch { return refuse("cannot read the parent process") }
        guard parent.uniqueid == me.puniqueid else {
            return refuse("the parent process is not the one that started the helper")
        }
        guard parent.uid == geteuid() else { return refuse("the parent process runs as another user") }
        guard let exe = PeerIdentity.path(getpid()), let helper = realPath(exe) else {
            return refuse("cannot read the helper's own path")
        }
        guard let entries = entries(forHelperAt: helper) else {
            return refuse("this helper is not inside a load-secrets installation (\(helper))")
        }

        var nodeOptions = false
        var dyld = false
        let (read, e) = PeerIdentity.procArgs(me.ppid) { env in
            if env.starts(with: "NODE_OPTIONS=".utf8) || env.elementsEqual("NODE_OPTIONS".utf8) { nodeOptions = true }
            if env.starts(with: "DYLD_".utf8) { dyld = true }
        }
        guard let args = read else { return refuse("cannot read the parent's command line (errno \(e))") }
        guard args.envCount > 0 else { return refuse("the parent's environment cannot be read") }
        if nodeOptions { return refuse("NODE_OPTIONS is set in the parent's environment") }
        if dyld { return refuse("a DYLD_ variable is set in the parent's environment") }

        let argv = args.argv
        guard args.argc == argv.count, argv.allSatisfy({ $0.utf8.count < PeerIdentity.maxStringBytes }) else {
            return refuse("the parent's command line is not `node <agent entry>`")
        }
        switch argv.count {
        case 2:
            guard sameFile(argv[1], entries.js) else {
                return refuse("the parent does not run the load-secrets agent of this installation")
            }
        case 4 where argv[1] == "--import" && entries.ts != nil && entries.loader != nil:
            guard let loader = loaderPath(argv[2]), sameFile(loader, [entries.loader!]) else {
                return refuse("the parent imports a loader other than this repository's tsx")
            }
            guard sameFile(argv[3], [entries.ts!]) else {
                return refuse("the parent does not run the load-secrets agent of this installation")
            }
        default:
            return refuse("the parent's command line is not `node <agent entry>`")
        }

        guard let again = try? PeerIdentity.info(me.ppid), again.uniqueid == parent.uniqueid,
              again.pidversion == parent.pidversion else {
            return refuse("the parent process changed while it was being checked")
        }
        return Outcome(ok: true, why: nil)
    }

    /// `arg` is absolute and has the realpath of one of `candidates` (each realpath'd; a missing one never matches).
    static func sameFile(_ arg: String, _ candidates: [String]) -> Bool {
        guard arg.hasPrefix("/"), let real = realPath(arg) else { return false }
        return candidates.contains { realPath($0) == real }
    }

    /// `--import`'s argument as a path: an absolute path, or a `file:` URL (as `pathToFileURL(...).href` writes it).
    static func loaderPath(_ s: String) -> String? {
        if s.hasPrefix("file:") {
            guard let url = URL(string: s), url.isFileURL, (url.host ?? "").isEmpty || url.host == "localhost" else {
                return nil
            }
            let p = url.path
            return p.hasPrefix("/") ? p : nil
        }
        return s.hasPrefix("/") ? s : nil
    }

    static func realPath(_ p: String) -> String? {
        guard let r = Darwin.realpath(p, nil) else { return nil }
        defer { free(r) }
        return String(cString: r)
    }
}

import Darwin
import Foundation

/// Starting the agent when its socket does not answer (ARCHITECTURE §15.2, "Agent lifetime"). The host runs only the
/// `agentCommand` the CLI saved (window.json), and only when it is exactly what the helper's launcher check accepts
/// (native/helper/Sources/Launcher.swift): `NODE ENTRY` with ENTRY's realpath the agent entry of this host's own
/// installation, or for the dev bundle `NODE --import LOADER TS` with this repository's tsx loader and
/// src/agent/main.ts. The installation is derived from the bundle's real path, never from input:
///   `<root>/node_modules/@load-secrets/darwin-<arch>/app/Load Secrets.app` → `<root>/dist/agent/main.js`, or the
///   hoisted `<prefix>/node_modules/load-secrets/dist/agent/main.js` (the same two the helper derives);
///   the dev bundle `<repo>/native/window/bin/Load Secrets.app` → `<repo>/dist/agent/main.js`, or the tsx form.
/// The agent gets the allow-listed environment of helperEnv() (PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG, LC_*)
/// plus LOAD_SECRETS_HOME, LOAD_SECRETS_AGENT_ORIGIN=gui and, only when it is `none`, LOAD_SECRETS_HELPER: never
/// NODE_OPTIONS or a DYLD_ variable, which would make the helper refuse its panels. Detached (setsid), cwd `/`,
/// stdin /dev/null, stdout and stderr appended to agent.log, no inherited descriptor (window.lock stays ours).
enum AgentStart {
    #if arch(arm64)
    static let packageDir = "darwin-arm64"
    #else
    static let packageDir = "darwin-x64"
    #endif
    static let bundleName = "Load Secrets.app"

    struct Entries: Equatable {
        var js: [String]
        var ts: String?
        var loader: String?
    }

    /// The agent entries of the installation this bundle belongs to, from its real path; nil outside any layout.
    static func entries(forBundleAt bundle: String) -> Entries? {
        let package = "/node_modules/@load-secrets/\(packageDir)/app/\(bundleName)"
        if bundle.hasSuffix(package) {
            let root = String(bundle.dropLast(package.count))
            return Entries(js: [root + "/dist/agent/main.js", root + "/node_modules/load-secrets/dist/agent/main.js"], ts: nil, loader: nil)
        }
        let dev = "/native/window/bin/\(bundleName)"
        if bundle.hasSuffix(dev) {
            let repo = String(bundle.dropLast(dev.count))
            return Entries(js: [repo + "/dist/agent/main.js"], ts: repo + "/src/agent/main.ts",
                           loader: repo + "/node_modules/tsx/dist/loader.mjs")
        }
        return nil
    }

    enum Decision: Equatable {
        case run(argv: [String])
        case refuse(String)
    }

    /// The argv to spawn for `command`, or why it is refused. Paths are compared by realpath; the argv run uses the
    /// verified real paths of the entry and the loader.
    static func decide(_ command: [String], bundle: String) -> Decision {
        guard !command.isEmpty else { return .refuse("no agent command saved (run secrets window once from a terminal)") }
        guard let entries = entries(forBundleAt: bundle) else { return .refuse("this window is not inside a load-secrets installation") }
        let node = command[0]
        guard node.hasPrefix("/"), isExecutableFile(node) else { return .refuse("the saved node is not an executable file") }
        // node's execPath, as the CLI saves it (process.execPath): never another interpreter given the entry.
        let base = ((HomePaths.realPath(node) ?? node) as NSString).lastPathComponent
        guard base == "node" || base == "nodejs" else { return .refuse("the saved command does not start node") }
        switch command.count {
        case 2:
            guard let entry = sameFile(command[1], entries.js) else {
                return .refuse("the saved command does not run the agent of this installation")
            }
            return .run(argv: [node, entry])
        case 4 where command[1] == "--import":
            guard let ts = entries.ts, let loader = entries.loader else {
                return .refuse("the tsx form is only for the dev build")
            }
            guard let loaderPath = loaderPath(command[2]), let realLoader = sameFile(loaderPath, [loader]) else {
                return .refuse("the saved command imports a loader other than this repository's tsx")
            }
            guard let realTs = sameFile(command[3], [ts]) else {
                return .refuse("the saved command does not run the agent of this installation")
            }
            return .run(argv: [node, "--import", realLoader, realTs])
        default:
            return .refuse("the saved command is not `node <agent entry>`")
        }
    }

    static func isExecutableFile(_ p: String) -> Bool {
        var st = stat()
        guard stat(p, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return false }
        return access(p, X_OK) == 0
    }

    /// `arg` is absolute and has the realpath of one of `candidates`: that realpath, else nil.
    static func sameFile(_ arg: String, _ candidates: [String]) -> String? {
        guard arg.hasPrefix("/"), let real = HomePaths.realPath(arg) else { return nil }
        return candidates.contains { HomePaths.realPath($0) == real } ? real : nil
    }

    /// `--import`'s argument as a path: absolute, or a `file:` URL (as `pathToFileURL(…).href` writes it).
    static func loaderPath(_ s: String) -> String? {
        if s.hasPrefix("file:") {
            guard let url = URL(string: s), url.isFileURL, (url.host ?? "").isEmpty || url.host == "localhost" else { return nil }
            let p = url.path
            return p.hasPrefix("/") ? p : nil
        }
        return s.hasPrefix("/") ? s : nil
    }

    static let allowedNames: Set<String> = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"]

    /// helperEnv() of src/run/spawn.ts, plus the agent's three variables.
    static func environment(home: String, from env: [String: String] = ProcessInfo.processInfo.environment) -> [String] {
        var out: [String: String] = [:]
        for (k, v) in env where allowedNames.contains(k) || isLocaleName(k) { out[k] = v }
        out["LOAD_SECRETS_HOME"] = home
        out["LOAD_SECRETS_AGENT_ORIGIN"] = "gui"
        if env["LOAD_SECRETS_HELPER"] == "none" { out["LOAD_SECRETS_HELPER"] = "none" }
        return out.keys.sorted().map { "\($0)=\(out[$0]!)" }
    }

    static func isLocaleName(_ k: String) -> Bool {
        guard k.hasPrefix("LC_"), k.count > 3 else { return false }
        return k.dropFirst(3).allSatisfy { ($0 >= "A" && $0 <= "Z") || $0 == "_" }
    }

    /// posix_spawn, detached (setsid), default signal dispositions, empty mask, only fds 0-2. Returns the pid.
    static func spawn(argv: [String], env: [String], log: String) -> pid_t? {
        var attr: posix_spawnattr_t?
        var actions: posix_spawn_file_actions_t?
        guard posix_spawnattr_init(&attr) == 0 else { return nil }
        defer { posix_spawnattr_destroy(&attr) }
        guard posix_spawn_file_actions_init(&actions) == 0 else { return nil }
        defer { posix_spawn_file_actions_destroy(&actions) }

        var all = sigset_t()
        sigfillset(&all)
        var none = sigset_t()
        sigemptyset(&none)
        posix_spawnattr_setsigdefault(&attr, &all)
        posix_spawnattr_setsigmask(&attr, &none)
        let flags = Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK)
        guard posix_spawnattr_setflags(&attr, flags) == 0 else { return nil }

        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_addopen(&actions, 1, log, O_WRONLY | O_APPEND | O_CREAT, 0o600)
        posix_spawn_file_actions_adddup2(&actions, 1, 2)
        posix_spawn_file_actions_addchdir_np(&actions, "/")

        let cArgv = argv.map { strdup($0) } + [nil]
        let cEnv = env.map { strdup($0) } + [nil]
        defer {
            cArgv.forEach { free($0) }
            cEnv.forEach { free($0) }
        }
        var pid: pid_t = 0
        let rc = posix_spawn(&pid, argv[0], &actions, &attr, cArgv, cEnv)
        guard rc == 0 else {
            Log.event("agent_spawn_failed", ["errno": Int(rc)])
            return nil
        }
        return pid
    }
}

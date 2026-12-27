import Darwin
import Foundation
import Security

/// The window attestation (docs/electron-app.md §5.2, §8.2): the `nativeWindow` flag of `peer` and the window process
/// of `se-agree`'s `window_auth`. It attests running code, never a client label or an executable's current bytes:
///
/// - The candidate comes only from the helper's own real path (Installation.swift); requests never supply an
///   executable or a requirement. Release: `BUNDLE/Contents/MacOS/Locket`, identifier `com.locket.app`.
///   Development uses the stock Electron executable in this checkout's node_modules.
/// - Its complete kernel argv must be one the app runs with (permitted): release `[exe]`, then optionally `--home ABS`
///   and a `-psn_` serial, each at most once; dev exactly `[exe, <repo>/.tmp-dist/electron-dev/build (by real path),
///   --home ABS]` plus optionally `--dev-url http://127.0.0.1:PORT/dev.html`. Every other argument (every Chromium
///   and Node switch: --remote-debugging-port, --inspect, --js-flags, --user-data-dir, …) fails.
/// - Its initial environment must be readable, whole (PeerIdentity.procArgs `.whole`: an area larger than
///   kern.argmax, or a read of another size than reported, attests nothing), and pass EnvironmentRules' window
///   rule: no `NODE_*`, `ELECTRON_*` or `DYLD_*` variable anywhere in the area (but the Info.plist's
///   `NODE_DISABLE_COMPILE_CACHE=1`, and `NODE_EXTRA_CA_CERTS`). Electron's main process is node: NODE_COMPILE_CACHE
///   would make the genuine, signed app run other bytecode for main.mjs.
/// - In a release installation the running process is valid against the candidate's signature (`signature`: TEAM and its identifier, with
///   entitlements exactly CodeSigning.appEntitlements), with CS_VALID, CS_RUNTIME and not CS_DEBUGGED
///   (CodeSigning.validGuest), by audit token when the agent passed one, else by pid; its on-disk bundle satisfies the
///   same requirement with every sealed resource (CodeSigning.staticFlags); it is valid again after that.
/// - Only a development helper installed in the checkout accepts stock Electron. It checks the
///   checkout paths and the agent's separate vault home in place of release code signing.
/// - The process tuple (pid, pidversion, uniqueid, start, uid, not a zombie) and its executable path are checked
///   before and after, so exec or pid reuse cannot carry an attestation over.
enum WindowTrust {
    struct Process: Decodable, Sendable {
        let pid: Int32
        let pidversion: UInt32
        let uniqueid: UInt64
        let start: UInt64

        init(_ info: PeerIdentity.Info) {
            pid = info.pid
            pidversion = UInt32(bitPattern: info.pidversion)
            uniqueid = info.uniqueid
            start = info.startUs
        }

        func matches(_ info: PeerIdentity.Info) -> Bool {
            pid > 1 && info.pid == pid && UInt32(bitPattern: info.pidversion) == pidversion
                && info.uniqueid == uniqueid && info.startUs == start && info.uid == geteuid()
                && info.status != PeerIdentity.zombie
        }
    }

    enum Form: Equatable {
        case release
        /// The dev app's first argument: the app code it runs.
        case development(build: String)
    }

    struct Candidate: Equatable {
        let executable: String
        let identifier: String
        let form: Form
    }

    /// What a candidate's running code must satisfy: this requirement, and exactly these entitlements.
    struct Signature: Equatable {
        let requirement: String
        let entitlements: [String: Bool]
    }

    /// Release verification also applies to a development helper placed in a release bundle.
    static func signature(_ candidate: Candidate) -> Signature? {
        guard case .release = candidate.form, let team = CodeSigning.team else { return nil }
        return Signature(requirement: CodeSigning.requirementText(identifier: candidate.identifier, team: team),
                         entitlements: CodeSigning.appEntitlements)
    }

    static func candidates(helper: String) -> [Candidate] {
        switch Installation.of(helper: helper) {
        case .release(let bundle):
            return [Candidate(executable: Installation.appExecutable(bundle), identifier: Installation.appIdentifier,
                              form: .release)]
        #if LS_RELEASE
        case .development: return []
        #else
        case .development(let repo):
            return [Candidate(executable: Installation.devAppExecutable(repo), identifier: Installation.devAppIdentifier,
                              form: .development(build: Installation.devBuild(repo)))]
        #endif
        case nil:
            return []
        }
    }

    static func attests(_ token: PeerIdentity.Token) -> Bool {
        guard token.euid == geteuid(), let info = try? PeerIdentity.info(token.pid),
              info.pidversion == token.pidversion else { return false }
        return attest(Process(info), audit: token.auditData)
    }

    /// The tuple is supplied only by the trusted agent after attesting the original socket. Recheck it before and
    /// after dynamic validation, and again after authentication, so exec/pid reuse cannot carry an approval over.
    static func attests(_ process: Process) -> Bool { attest(process, audit: nil) }

    /// Each helper-owned panel has its own exact argv, distinct from the vault window.
    enum PanelMode: String {
        case run = "--run-panel"
        case token = "--token-panel"

        func arguments(_ form: Form) -> [String] {
            switch form {
            case .release: return [rawValue]
            case .development(let build): return [build, rawValue]
            }
        }
    }

    static func attestsPanel(_ process: Process, mode: PanelMode) -> Bool { attest(process, audit: nil, panel: mode) }

    /// Only complete kernel argv, and only the arguments the app is launched with (see the header).
    static func permittedArguments(_ args: PeerIdentity.ProcArgs, form: Form) -> Bool {
        guard args.complete, args.argc == args.argv.count, !args.argv.isEmpty else { return false }
        return permitted(Array(args.argv.dropFirst()), form: form)
    }

    /// `rest` is argv after the executable.
    static func permitted(_ rest: [String], form: Form) -> Bool {
        switch form {
        case .release:
            var home = false
            var serial = false
            var i = 0
            while i < rest.count {
                if rest[i] == "--home" && !home {
                    guard i + 1 < rest.count, rest[i + 1].hasPrefix("/") else { return false }
                    home = true
                    i += 2
                } else if isSerial(rest[i]) && !serial {
                    serial = true
                    i += 1
                } else {
                    return false
                }
            }
            return true
        case .development(let build):
            guard rest.count == 3 || rest.count == 5, rest[0].hasPrefix("/"),
                  let real = LauncherCheck.realPath(rest[0]), real == LauncherCheck.realPath(build),
                  rest[1] == "--home", rest[2].hasPrefix("/") else { return false }
            return rest.count == 3 || (rest[3] == "--dev-url" && isDevURL(rest[4]))
        }
    }

    /// LaunchServices' legacy process serial number: `-psn_` then ASCII digits and underscores.
    static func isSerial(_ s: String) -> Bool {
        let tail = s.utf8.dropFirst(5)
        return s.hasPrefix("-psn_") && !tail.isEmpty && tail.allSatisfy { (48...57).contains($0) || $0 == UInt8(ascii: "_") }
    }

    /// Exactly `http://127.0.0.1:PORT/dev.html`, PORT 1-65535 in canonical decimal (src/app/contracts.ts parseDevUrl).
    static func isDevURL(_ s: String) -> Bool {
        let prefix = "http://127.0.0.1:", suffix = "/dev.html"
        guard s.hasPrefix(prefix), s.hasSuffix(suffix), s.utf8.count > prefix.utf8.count + suffix.utf8.count else { return false }
        let port = s.utf8.dropFirst(prefix.utf8.count).dropLast(suffix.utf8.count)
        guard port.count <= 5, port.first != UInt8(ascii: "0"), port.allSatisfy({ (48...57).contains($0) }),
              let n = Int(String(decoding: port, as: UTF8.self)) else { return false }
        return (1...65535).contains(n)
    }

    #if !LS_RELEASE
    /// The agent launches both peer and se-agree. Read its startup home, independent of the window.
    private static func matchesDevHome(_ home: String) -> Bool {
        guard let real = LauncherCheck.realPath(home), let user = getpwuid(geteuid()) else { return false }
        for base in [NSHomeDirectory(), String(cString: user.pointee.pw_dir)] {
            if real == LauncherCheck.realPath(base + "/Library/Application Support/locket") { return false }
        }
        let prefix = "LOCKET_HOME=".utf8
        var agentHome: String?
        let (args, _) = PeerIdentity.procArgs(getppid(), onEnv: { entry in
            if entry.starts(with: prefix) { agentHome = String(decoding: entry.dropFirst(prefix.count), as: UTF8.self) }
        })
        return args != nil && agentHome.flatMap(LauncherCheck.realPath) == real
    }
    #endif

    private static func attest(_ process: Process, audit: Data?, panel: PanelMode? = nil) -> Bool {
        var scan = EnvironmentRules.Scan(.window)
        guard let before = try? PeerIdentity.info(process.pid), process.matches(before),
              let helperPath = PeerIdentity.path(getpid()), let helper = LauncherCheck.realPath(helperPath),
              let processPath = PeerIdentity.path(process.pid), let executable = LauncherCheck.realPath(processPath),
              let arguments = PeerIdentity.procArgs(process.pid, onEnv: { scan.add($0, trailing: false) },
                                                    onTrailing: { scan.add($0, trailing: true) }).0,
              arguments.envCount > 0, scan.problem == nil,
              let candidate = candidates(helper: helper).first(where: {
                  guard LauncherCheck.realPath($0.executable) == executable else { return false }
                  if let panel {
                      return arguments.complete && arguments.argc == arguments.argv.count
                          && Array(arguments.argv.dropFirst()) == panel.arguments($0.form)
                  }
                  return permittedArguments(arguments, form: $0.form)
              }) else { return false }

        switch candidate.form {
        case .release:
            let guest: CodeSigning.Guest = audit.map { .audit($0) } ?? .pid(process.pid)
            guard let signature = signature(candidate), let requirement = CodeSigning.requirement(signature.requirement),
                  let code = CodeSigning.validGuest(guest, requirement: requirement, entitlements: signature.entitlements),
                  CodeSigning.staticallyValid(code, requirement: requirement),
                  SecCodeCheckValidity(code, [], requirement) == errSecSuccess else { return false }
        case .development(let build):
            #if LS_RELEASE
            return false
            #else
            guard executable == candidate.executable, LauncherCheck.realPath(build) == build else { return false }
            // Panels are spawned directly by this helper. A vault window must use its agent's home.
            if panel == nil && !matchesDevHome(arguments.argv[3]) { return false }
            #endif
        }
        guard let after = try? PeerIdentity.info(process.pid), process.matches(after),
              let afterPath = PeerIdentity.path(process.pid), LauncherCheck.realPath(afterPath) == executable else { return false }
        return true
    }
}

/// `debug-trust` (hidden, for test.sh and scripts/verify-app.mjs; never shows UI, attests nothing): the rules above as
/// this binary applies them from its own real path. `{window_argv?, window_env?, agent_argv?, agent_env?, parent_env?,
/// bundle?, entitlements?}` → `{type:'trust', flavor, installation, team,
/// launcher, window, window_argv_ok, window_env_ok, agent_argv_why, agent_env_why, parent_env_why, bundle_ok,
/// entitlements_ok, node_entitlements_ok, window_entitlements_ok}`. Each window candidate carries the requirement and
/// the entitlement names of its `signature` (null when no signature is required or available).
/// An environment is a list of `NAME=VALUE` strings where an empty string ends the environment proper (later strings
/// are trailing, as procargs reads them); `parent_env: true` applies the agent rule to this helper's actual parent,
/// whose area is read as the launcher check reads it (whole, or refused);
/// `bundle: true` runs the launcher's static validation of BUNDLE (release with TEAM, else null); `entitlements` is
/// checked against the app's set, the node's, and the first window candidate's signature (`window_entitlements_ok`,
/// null without one). A field not asked about is null.
enum DebugTrust {
    struct Request: Decodable {
        let window_argv: [String]?
        let window_env: [String]?
        let agent_argv: [String]?
        let agent_env: [String]?
        let parent_env: Bool?
        let bundle: Bool?
    }

    /// Why `env` (see the header) fails `rule`: "" when it passes.
    static func environmentWhy(_ env: [String], rule: EnvironmentRules.Rule) -> String {
        var scan = EnvironmentRules.Scan(rule)
        var trailing = false
        var count = 0
        for s in env {
            if s.isEmpty { trailing = true; continue }
            if !trailing { count += 1 }
            scan.add(Array(s.utf8)[...], trailing: trailing)
        }
        guard count > 0 else { return "the parent's environment cannot be read" }
        return scan.problem ?? ""
    }

    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        guard let exe = PeerIdentity.path(getpid()), let helper = LauncherCheck.realPath(exe) else {
            throw HelperError(.internalError, "cannot read the helper's own path")
        }
        let candidates = WindowTrust.candidates(helper: helper)
        let signatures = candidates.map(WindowTrust.signature)
        var entitlements: JSONValue = .null
        var nodeEntitlements: JSONValue = .null
        var windowEntitlements: JSONValue = .null
        if let object = try? JSONSerialization.jsonObject(with: input.body) as? [String: Any],
           let given = object["entitlements"] {
            guard let dict = given as? [String: Any] else { throw HelperError(.badRequest, "field `entitlements` has the wrong type (expected object)") }
            entitlements = .bool(CodeSigning.entitlementsAllowed(dict, allowed: CodeSigning.appEntitlements))
            nodeEntitlements = .bool(CodeSigning.entitlementsAllowed(dict, allowed: CodeSigning.nodeEntitlements))
            if let first = signatures.first, let signature = first {
                windowEntitlements = .bool(CodeSigning.entitlementsAllowed(dict, allowed: signature.entitlements))
            }
        }
        let installation = Installation.of(helper: helper)
        let team = CodeSigning.team
        var place: JSONValue = .null
        var launcher: JSONValue = .null
        switch installation {
        case .release(let bundle):
            place = .object([("kind", .string("release")), ("bundle", .string(bundle))])
            launcher = .object([
                ("node", .string(Installation.node(bundle))),
                ("entry", .string(Installation.agentEntry(bundle))),
                ("requirement", team.map { .string(CodeSigning.requirementText(identifier: Installation.nodeIdentifier, team: $0)) } ?? .null),
            ])
        case .development(let repo):
            place = .object([("kind", .string("development")), ("repo", .string(repo))])
            launcher = .object([
                ("node", .null),
                ("entry", .string(Installation.devAgentEntry(repo))),
                ("requirement", .null),
            ])
        case nil:
            break
        }
        let window: [JSONValue] = zip(candidates, signatures).map { c, signature in
            var build: JSONValue = .null
            if case .development(let b) = c.form { build = .string(b) }
            return .object([
                ("executable", .string(c.executable)),
                ("identifier", .string(c.identifier)),
                ("build", build),
                ("requirement", signature.map { .string($0.requirement) } ?? .null),
                ("entitlements", signature.map { .array($0.entitlements.keys.sorted().map { .string($0) }) } ?? .null),
            ])
        }
        var argvOk: JSONValue = .null
        if let argv = req.window_argv {
            var args = PeerIdentity.ProcArgs()
            args.argc = argv.count
            args.argv = argv
            argvOk = .bool(candidates.first.map { WindowTrust.permittedArguments(args, form: $0.form) } ?? false)
        }
        var windowEnvOk: JSONValue = .null
        if let env = req.window_env { windowEnvOk = .bool(environmentWhy(env, rule: .window).isEmpty) }
        let none: JSONValue = .string("no installation")
        var agentWhy: JSONValue = .null
        if let argv = req.agent_argv {
            agentWhy = installation.map { .string(LauncherCheck.commandLineProblem(argv, installation: $0) ?? "") } ?? none
        }
        var agentEnvWhy: JSONValue = .null
        if let env = req.agent_env {
            agentEnvWhy = installation.map { .string(environmentWhy(env, rule: EnvironmentRules.agent($0))) } ?? none
        }
        var parentEnvWhy: JSONValue = .null
        if req.parent_env == true {
            parentEnvWhy = installation.map { i in
                var scan = EnvironmentRules.Scan(EnvironmentRules.agent(i))
                let (read, e) = PeerIdentity.procArgs(getppid(), onEnv: { scan.add($0, trailing: false) },
                                                      onTrailing: { scan.add($0, trailing: true) })
                guard let args = read else { return .string(PeerIdentity.unreadableWhy(e)) }
                guard args.envCount > 0 else { return .string("the parent's environment cannot be read") }
                return .string(scan.problem ?? "")
            } ?? none
        }
        var bundleOk: JSONValue = .null
        if req.bundle == true, case .release(let bundle) = installation, let team {
            bundleOk = .bool(CodeSigning.bundleValid(bundle, team: team))
        }
        let fields: [(String, JSONValue)] = [
            (Key.type, .string("trust")),
            ("flavor", .string(Installation.flavor)),
            ("installation", place),
            ("team", team.map { .string($0) } ?? .null),
        ]
        return .object(fields + [
            ("launcher", launcher),
            ("window", .array(window)),
            ("window_argv_ok", argvOk),
            ("window_env_ok", windowEnvOk),
            ("agent_argv_why", agentWhy),
            ("agent_env_why", agentEnvWhy),
            ("parent_env_why", parentEnvWhy),
            ("bundle_ok", bundleOk),
            ("entitlements_ok", entitlements),
            ("node_entitlements_ok", nodeEntitlements),
            ("window_entitlements_ok", windowEntitlements),
        ])
    }
}

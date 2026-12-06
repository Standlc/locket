import Darwin
import Foundation
import Security

/// The `se-agree` launcher check (ARCHITECTURE §12.1, docs/electron-app.md §5.1), run before anything else: before
/// the request is read, the key blob loaded or any UI shown. The helper reads its parent with the same kernel calls as
/// `peer` and requires:
///
/// - the parent's uniqueid equals the helper's own puniqueid: it is the process that started the helper, not a
///   successor that inherited the pid or a process that adopted it;
/// - the parent runs as this user, and its whole environment area is readable and passes EnvironmentRules for the
///   installation: never a `NODE_*` (NODE_OPTIONS, NODE_COMPILE_CACHE, …) or `DYLD_*` variable, and in a release
///   exactly the names the agent is started with (the agent always runs with the allow-listed helperEnv()). The area
///   is read whole or not at all (PeerIdentity.procArgs `.whole`): one larger than kern.argmax (a read would return
///   only its last bytes, which can be made to read as a forged command line), or a read of another size than the
///   kernel reported, is refused;
/// - its command line is the agent of the helper's own installation (Installation.swift), derived from the helper's
///   own real path (never from input):
///     release, `BUNDLE/Contents/Helpers/` → argv exactly `NODE --disable-sigusr1 BUNDLE/Contents/Resources/cli/dist/agent/main.js`,
///     the entry byte for byte (what the CLI and the app pass: a real path) and with no link on its path now; the
///     parent's executable (proc_pidpath, real path) is `BUNDLE/Contents/Helpers/node`; the running parent is valid
///     against TEAM and `com.locket.node` (CodeSigning.validGuest: CS_VALID, CS_RUNTIME, not CS_DEBUGGED,
///     entitlements exactly CodeSigning.nodeEntitlements); and BUNDLE on disk passes a strict static validation
///     against TEAM and `com.locket.app` (CodeSigning.staticFlags: every sealed resource, Resources/cli
///     included). A helper built without TEAM refuses;
///     the dev build `<repo>/native/helper/bin/` (never in the release flavour) → `NODE <repo>/dist/agent/main.js`,
///     or `NODE --import LOADER <repo>/src/agent/main.ts` where LOADER (a path or a file: URL) is
///     `<repo>/node_modules/tsx/dist/loader.mjs` (what src/agent/client.ts spawns; the only accepted flags, dev
///     only), compared by real path, on any node;
/// - the parent is still the same process image (uniqueid and pidversion, and the same executable) after these reads.
///
/// This keeps other code from using *our* helper to put a convincing panel in front of a Touch ID whose result
/// unlocks the vault. It is not a wall: the key blob in the vault file is usable by any process of this user, so code
/// that brings its own binary can show its own panel (SPEC "Threat model").
enum LauncherCheck {
    struct Outcome {
        let ok: Bool
        let why: String?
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
        guard let installation = Installation.of(helper: helper) else {
            return refuse("this helper is not inside a Locket installation (\(helper))")
        }
        var team: String?
        if case .release = installation {
            team = CodeSigning.team
            if team == nil {
                return refuse("this helper was built without a Team ID (ad hoc), so it cannot verify the agent's node")
            }
        }

        var scan = EnvironmentRules.Scan(EnvironmentRules.agent(installation))
        let (read, e) = PeerIdentity.procArgs(me.ppid, onEnv: { scan.add($0, trailing: false) },
                                              onTrailing: { scan.add($0, trailing: true) })
        guard let args = read else { return refuse(PeerIdentity.unreadableWhy(e)) }
        guard args.envCount > 0 else { return refuse("the parent's environment cannot be read") }
        if let why = scan.problem { return refuse(why) }

        let argv = args.argv
        guard args.complete, args.argc == argv.count, argv.allSatisfy({ $0.utf8.count < PeerIdentity.maxStringBytes }) else {
            return refuse("the parent's command line is not `node <agent entry>`")
        }
        if let why = commandLineProblem(argv, installation: installation) { return refuse(why) }

        var parentExecutable: String?
        if case .release(let bundle) = installation, let team {
            guard let path = PeerIdentity.path(me.ppid), let real = realPath(path),
                  real == realPath(Installation.node(bundle)) else {
                return refuse("the parent is not the node of this installation")
            }
            parentExecutable = real
            guard let requirement = CodeSigning.requirement(identifier: Installation.nodeIdentifier, team: team) else {
                return refuse("cannot build the code requirement for the agent's node")
            }
            guard let before = try? PeerIdentity.info(me.ppid), before.uniqueid == parent.uniqueid,
                  before.pidversion == parent.pidversion,
                  CodeSigning.validGuest(.pid(me.ppid), requirement: requirement, entitlements: CodeSigning.nodeEntitlements) != nil else {
                return refuse("the parent's node is not validly signed by this installation's team")
            }
            guard NodePeer.trustedLauncher(of: parent, mode: .agent, helper: helper, team: team) else {
                return refuse("the agent was not started by this installation's signed daemon launcher")
            }
            guard CodeSigning.bundleValid(bundle, team: team) else {
                return refuse("this installation's bundle does not pass a strict validation against its team")
            }
        }

        guard let again = try? PeerIdentity.info(me.ppid), again.uniqueid == parent.uniqueid,
              again.pidversion == parent.pidversion else {
            return refuse("the parent process changed while it was being checked")
        }
        if let parentExecutable {
            guard let path = PeerIdentity.path(me.ppid), realPath(path) == parentExecutable else {
                return refuse("the parent process changed while it was being checked")
            }
        }
        return Outcome(ok: true, why: nil)
    }

    /// nil when `argv` (complete, each bounded) is the agent command line of `installation`; else why not.
    static func commandLineProblem(_ argv: [String], installation: Installation) -> String? {
        let wrong = "the parent's command line is not `node <agent entry>`"
        let other = "the parent does not run the locket agent of this installation"
        switch installation {
        case .release(let bundle):
            guard argv.count == 3, argv[1] == "--disable-sigusr1" else { return wrong }
            let entry = Installation.agentEntry(bundle)
            let exact = argv[2].utf8.elementsEqual(entry.utf8) && realPath(entry)?.utf8.elementsEqual(entry.utf8) == true
            return exact ? nil : other
        case .development(let repo):
            switch argv.count {
            case 2:
                return sameFile(argv[1], [Installation.devAgentEntry(repo)]) ? nil : other
            case 4 where argv[1] == "--import":
                guard let loader = loaderPath(argv[2]), sameFile(loader, [Installation.devLoader(repo)]) else {
                    return "the parent imports a loader other than this repository's tsx"
                }
                return sameFile(argv[3], [Installation.devAgentSource(repo)]) ? nil : other
            default:
                return wrong
            }
        }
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

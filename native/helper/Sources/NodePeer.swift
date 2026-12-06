import Darwin
import Foundation
import Security

/// The signed Node runtime is shared by the CLI and daemon. A release connection must match the installed
/// entrypoint, startup options, environment, signing team, entitlements and bundle seal for its role.
enum NodePeer {
    enum LaunchMode: String {
        case cli = "launch-cli"
        case agent = "launch-agent"
    }

    enum Role {
        case cli
        case agent(home: String)

        var launchMode: LaunchMode {
            switch self {
            case .cli: return .cli
            case .agent: return .agent
            }
        }
    }

    struct AgentRequest: Decodable {
        let home: String
    }

    /// The client waits for the daemon's fixed greeting so the peer has used the socket, then passes that
    /// same connected stream as fd 3. No vault request has been written to it yet.
    static func verifyAgent(_ input: RequestInput, fd: Int32 = 3) throws -> JSONValue {
        let request = try RequestDecoder.decode(AgentRequest.self, from: input)
        guard request.home.hasPrefix("/"), !request.home.utf8.contains(0),
              let home = LauncherCheck.realPath(request.home),
              case .token(let token) = PeerIdentity.token(fd: fd),
              attests(token, role: .agent(home: home)),
              case .token(let again) = PeerIdentity.token(fd: fd), again.auditData == token.auditData else {
            throw HelperError(.peerUnavailable, "the connected daemon could not be verified for this vault", errno: 0)
        }
        return Response.ok()
    }

    static func attests(_ token: PeerIdentity.Token, role: Role) -> Bool {
        guard Installation.flavor == "release", token.euid == geteuid(), token.ruid == token.euid,
              let helperPath = PeerIdentity.path(getpid()), let helper = LauncherCheck.realPath(helperPath),
              case .release(let bundle) = Installation.of(helper: helper), let team = CodeSigning.team,
              let before = try? PeerIdentity.info(token.pid), before.pidversion == token.pidversion,
              let path = PeerIdentity.path(token.pid), let exe = LauncherCheck.realPath(path),
              exe.utf8.elementsEqual(Installation.node(bundle).utf8) else { return false }
        let process = WindowTrust.Process(before)
        guard process.matches(before), startupMatches(token.pid, bundle: bundle, role: role),
              trustedLauncher(of: before, mode: role.launchMode, helper: helper, team: team),
              let requirement = CodeSigning.requirement(identifier: Installation.nodeIdentifier, team: team),
              let guest = CodeSigning.validGuest(.audit(token.auditData), requirement: requirement,
                                                 entitlements: CodeSigning.nodeEntitlements),
              CodeSigning.staticallyValid(guest, requirement: requirement),
              CodeSigning.bundleValid(bundle, team: team),
              SecCodeCheckValidity(guest, [], requirement) == errSecSuccess,
              let after = try? PeerIdentity.info(token.pid), process.matches(after),
              let afterPath = PeerIdentity.path(token.pid),
              LauncherCheck.realPath(afterPath)?.utf8.elementsEqual(exe.utf8) == true else { return false }
        return true
    }

    /// The kernel identifies Node as an interpreter; its command line by itself does not establish who started
    /// that script. The direct parent must still be our signed fixed-function launcher. Match the kernel's parent
    /// unique ID and bracket all parent checks to exclude adoption, exec or PID reuse during verification.
    static func trustedLauncher(of child: PeerIdentity.Info, mode: LaunchMode, helper: String, team: String) -> Bool {
        guard child.ppid > 1, let parent = try? PeerIdentity.info(child.ppid), parent.uniqueid == child.puniqueid,
              let path = PeerIdentity.path(parent.pid),
              LauncherCheck.realPath(path)?.utf8.elementsEqual(helper.utf8) == true else { return false }
        let process = WindowTrust.Process(parent)
        guard process.matches(parent),
              let args = PeerIdentity.procArgs(parent.pid, argvPrefix: 2).0, args.complete, args.argv.count == 2,
              args.argv[1] == mode.rawValue, mode == .cli || args.argc == 2,
              let requirement = CodeSigning.requirement(identifier: "com.locket.helper", team: team),
              let guest = CodeSigning.validGuest(.pid(parent.pid), requirement: requirement, entitlements: [:]),
              CodeSigning.staticallyValid(guest, requirement: requirement),
              let after = try? PeerIdentity.info(parent.pid), process.matches(after),
              let currentChild = try? PeerIdentity.info(child.pid), WindowTrust.Process(child).matches(currentChild),
              currentChild.ppid == parent.pid && currentChild.puniqueid == parent.uniqueid else { return false }
        return true
    }

    private static func startupMatches(_ pid: Int32, bundle: String, role: Role) -> Bool {
        let entry: String
        let rule: EnvironmentRules.Rule
        switch role {
        case .agent:
            entry = Installation.agentEntry(bundle)
            rule = .agentRelease
        case .cli:
            entry = Installation.cliEntry(bundle)
            rule = .cliRelease
        }
        var scan = EnvironmentRules.Scan(rule)
        var homes = 0
        var homeMatches = false
        let prefix = "LOCKET_HOME=".utf8
        let (args, _) = PeerIdentity.procArgs(pid, argvPrefix: 3, onEnv: { bytes in
            scan.add(bytes, trailing: false)
            if case .agent(let expected) = role, bytes.starts(with: prefix) {
                homes += 1
                if let path = String(bytes: bytes.dropFirst(prefix.count), encoding: .utf8), path.hasPrefix("/") {
                    homeMatches = LauncherCheck.realPath(path)?.utf8.elementsEqual(expected.utf8) == true
                }
            }
        }, onTrailing: { scan.add($0, trailing: true) })
        guard let args, args.complete, args.envCount > 0, scan.problem == nil, args.argv.count == 3,
              args.argv[1] == "--disable-sigusr1", args.argv[2].utf8.elementsEqual(entry.utf8),
              LauncherCheck.realPath(entry)?.utf8.elementsEqual(entry.utf8) == true else { return false }
        switch role {
        case .agent: return args.argc == 3 && homes == 1 && homeMatches
        case .cli: return args.argc >= 3
        }
    }
}

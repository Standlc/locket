/// The environment rules of the launcher check (Launcher.swift, docs/electron-app.md §5.1) and the window attestation
/// (WindowTrust.swift, §5.2), applied to a process's initial environment as the kernel holds it (`KERN_PROCARGS2`,
/// PeerIdentity.procArgs): each string is looked at as raw bytes, by its name only, and never copied out.
///
/// - Every rule reads the whole environment area: the environment, then (`trailing`) every string after its end, so
///   an empty string in envp hides nothing. Trailing strings are otherwise the kernel's `apple` strings, whose keys
///   are lowercase. The area is read whole or not at all (procArgs `.whole`): an area larger than kern.argmax, or a
///   read of another size than the kernel reported, is refused by the callers before any rule could pass it.
/// - Every rule refuses any `NODE_*` variable (NODE_OPTIONS, NODE_COMPILE_CACHE, NODE_ICU_DATA, NODE_EXTRA_CA_CERTS,
///   NODE_PATH, …: each changes what node runs or trusts; the compile cache replaces a module's code with cached
///   bytecode whose checks a writer of the cache controls), but for the window's two exceptions below, and any
///   `DYLD_*` variable.
/// - The agent, release (`agentRelease`): moreover every environment string is `NAME=VALUE` with NAME one the agent is
///   started with (src/run/spawn.ts helperEnv, src/agent/client.ts agentEnv, src/app/main/agent-start.ts
///   agentEnvironment): PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG, `LC_[A-Z_]+`, LOCKET_HOME,
///   LOCKET_AGENT_ORIGIN, LOCKET_HELPER; and every trailing `key=value` has a lowercase key
///   (`[a-z0-9_]+`, what the kernel writes; nothing node, OpenSSL or ICU reads).
/// - The agent, dev build (`agentDevelopment`): the NODE_ and DYLD_ rule only (the dev rule runs any node anyway).
/// - The window (`window`): also no `ELECTRON_*` variable (none is needed; a LaunchServices launch has launchd's
///   environment), with two exceptions to the NODE_ rule: exactly `NODE_DISABLE_COMPILE_CACHE=1`, which the app's
///   Info.plist sets (LSEnvironment) so that node never loads a compile cache, and `NODE_EXTRA_CA_CERTS` with any
///   value. Node reads that file as additional trusted CAs. Squirrel.Mac uses the native macOS TLS trust settings
///   to fetch updates and verifies each new app against the installed app's code-signing requirement.
///   Managed Macs put extra CAs in launchd's environment (`launchctl setenv`, for a TLS-inspecting
///   proxy). Every LaunchServices launch inherits that and LSEnvironment cannot remove a variable, so refusing it
///   would leave those users without an edit session and nothing to tell them why. Every other NODE_ name still
///   changes what node runs (NODE_OPTIONS, NODE_COMPILE_CACHE, NODE_PATH, NODE_REPL_EXTERNAL_MODULE) or reads
///   (NODE_ICU_DATA), and is refused.
enum EnvironmentRules {
    enum Rule {
        case agentRelease, agentDevelopment, cliRelease, window
    }

    /// Fed every string of one environment area in order; `problem` is the first refusal.
    struct Scan {
        let rule: Rule
        private(set) var problem: String?

        init(_ rule: Rule) { self.rule = rule }

        mutating func add(_ s: ArraySlice<UInt8>, trailing: Bool) {
            guard problem == nil, !s.isEmpty else { return }
            problem = EnvironmentRules.problem(s, trailing: trailing, rule: rule)
        }
    }

    static let agentNames: Set<String> = [
        "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG",
        "LOCKET_HOME", "LOCKET_AGENT_ORIGIN", "LOCKET_HELPER",
    ]
    static let disableCompileCache = "NODE_DISABLE_COMPILE_CACHE=1"
    /// Allowed in the window's environment by name, any value (see the header).
    static let extraCACerts = "NODE_EXTRA_CA_CERTS"

    /// Why `s` (one non-empty string of the area) is refused under `rule`, or nil.
    static func problem(_ s: ArraySlice<UInt8>, trailing: Bool, rule: Rule) -> String? {
        let name = s.prefix { $0 != UInt8(ascii: "=") }
        if rule == .window && (s.elementsEqual(disableCompileCache.utf8) || name.elementsEqual(extraCACerts.utf8)) { return nil }
        if name.elementsEqual("NODE_OPTIONS".utf8) { return "NODE_OPTIONS is set in the parent's environment" }
        if name.starts(with: "NODE_".utf8) { return "a NODE_ variable is set in the parent's environment" }
        if name.starts(with: "DYLD_".utf8) { return "a DYLD_ variable is set in the parent's environment" }
        if rule == .window && name.starts(with: "ELECTRON_".utf8) { return "an ELECTRON_ variable is set in the environment" }
        // A terminal launch carries the user's environment for child commands. Keep runtime loader and
        // crypto-provider controls out of the signed CLI, including after an embedded empty envp element.
        if rule == .cliRelease && (name.starts(with: "OPENSSL_".utf8) || name.elementsEqual("ICU_DATA".utf8)) {
            return "a runtime loader variable is set in the CLI environment"
        }
        guard rule == .agentRelease else { return nil }
        if trailing {
            let kernel = name.count == s.count
                || (!name.isEmpty && name.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == UInt8(ascii: "_") })
            return kernel ? nil : "the parent's environment holds a variable after an empty string"
        }
        guard name.count < s.count, allowedAgentName(name) else {
            return "the parent's environment holds a variable the agent is never started with"
        }
        return nil
    }

    static func allowedAgentName(_ name: ArraySlice<UInt8>) -> Bool {
        if name.count > 3, name.starts(with: "LC_".utf8),
           name.dropFirst(3).allSatisfy({ (65...90).contains($0) || $0 == UInt8(ascii: "_") }) { return true }
        return agentNames.contains(String(decoding: name, as: UTF8.self))
    }

    /// The rule for an agent of `installation`.
    static func agent(_ installation: Installation) -> Rule {
        if case .release = installation { return .agentRelease }
        return .agentDevelopment
    }
}

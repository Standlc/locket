import Darwin
import Foundation
import Security

/// Native-window identity is an attestation of running code, not a client label or an executable's current bytes.
/// The signed window build generates the cdhash pins compiled into this helper. Dynamic validation against those
/// pins rejects a process whose executable was replaced after launch. Only this installation's app paths qualify.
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

    struct Candidate {
        let executable: String
        let identifier: String
        let cdhash: String
    }

    static let executableSuffix = "/Load Secrets.app/Contents/MacOS/load-secrets-window"
    static let releaseIdentifier = "com.load-secrets.window"
    static let devIdentifier = "com.load-secrets.window.dev"

    /// Candidates come only from the helper's own real path; requests never supply an executable or code hash.
    static func candidates(helper: String) -> [Candidate] {
        let bin = (helper as NSString).deletingLastPathComponent
        for arch in ["arm64", "x64"] {
            let suffix = "/node_modules/@load-secrets/darwin-\(arch)/bin"
            if bin.hasSuffix(suffix), let pin = WindowPins.release[arch] {
                let package = (bin as NSString).deletingLastPathComponent
                return [Candidate(executable: package + "/app" + executableSuffix, identifier: releaseIdentifier, cdhash: pin)]
            }
        }
        let devSuffix = "/native/helper/bin"
        guard bin.hasSuffix(devSuffix) else { return [] }
        let root = String(bin.dropLast(devSuffix.count))
        var out: [Candidate] = []
        if let pin = WindowPins.development {
            out.append(Candidate(executable: root + "/native/window/bin" + executableSuffix, identifier: devIdentifier, cdhash: pin))
        }
        // A repository's helper also services its packaged hosts during offscreen release validation.
        for arch in ["arm64", "x64"] {
            if let pin = WindowPins.release[arch] {
                out.append(Candidate(executable: root + "/packages/darwin-\(arch)/app" + executableSuffix,
                                     identifier: releaseIdentifier, cdhash: pin))
            }
        }
        return out
    }

    static func attests(_ token: PeerIdentity.Token) -> Bool {
        guard token.euid == geteuid(), let info = try? PeerIdentity.info(token.pid),
              info.pidversion == token.pidversion else { return false }
        return attest(Process(info), audit: token.auditData)
    }

    /// The tuple is supplied only by the trusted agent after attesting the original socket. Recheck it before and
    /// after dynamic validation, and again after authentication, so exec/pid reuse cannot carry an approval over.
    static func attests(_ process: Process) -> Bool { attest(process, audit: nil) }

    /// Read only complete kernel argv. Test hooks, arbitrary resources and inspector mode must never acquire app
    /// privileges, even though they run the same signed executable. Explicit Vite is a dev-install-only exception.
    static func permittedArguments(_ args: PeerIdentity.ProcArgs, development: Bool) -> Bool {
        guard args.complete, args.argc == args.argv.count, !args.argv.isEmpty else { return false }
        var i = 1
        var modeSeen = false
        var homeSeen = false
        var devSeen = false
        while i < args.argv.count {
            let value = args.argv[i]
            switch value {
            case "serve" where !modeSeen: modeSeen = true
            case "--offscreen": break // Sealed resources, no eval hooks; safe for noninteractive identity tests.
            case "--home" where !homeSeen:
                i += 1
                guard i < args.argv.count, args.argv[i].hasPrefix("/") else { return false }
                homeSeen = true
            case "--dev-url" where development && !devSeen:
                i += 1
                guard i < args.argv.count, let url = URL(string: args.argv[i]), url.scheme == "http",
                      url.host == "127.0.0.1", let port = url.port, (1...65535).contains(port),
                      url.user == nil, url.password == nil, url.path == "/dev.html", url.query == nil,
                      url.fragment == nil else { return false }
                devSeen = true
            default:
                // Legacy LaunchServices process serial number is harmless; unknown AppKit/options fail closed.
                guard value.hasPrefix("-psn_"), value.dropFirst(5).allSatisfy({ $0.isNumber || $0 == "_" }) else { return false }
            }
            i += 1
        }
        return !devSeen || homeSeen
    }

    private static func attest(_ process: Process, audit: Data?) -> Bool {
        guard let before = try? PeerIdentity.info(process.pid), process.matches(before),
              let helperPath = PeerIdentity.path(getpid()), let helper = LauncherCheck.realPath(helperPath),
              let processPath = PeerIdentity.path(process.pid), let executable = LauncherCheck.realPath(processPath),
              let arguments = PeerIdentity.procArgs(process.pid).0
        else { return false }
        let matching = candidates(helper: helper).filter {
            LauncherCheck.realPath($0.executable) == executable && validHash($0.cdhash)
                && permittedArguments(arguments, development: $0.identifier == devIdentifier)
        }
        guard !matching.isEmpty else { return false }

        let attributes: [String: Any]
        if let audit { attributes = [kSecGuestAttributeAudit as String: audit] }
        else { attributes = [kSecGuestAttributePid as String: NSNumber(value: process.pid)] }
        var guest: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &guest) == errSecSuccess,
              let guest else { return false }
        var accepted = false
        for candidate in matching {
            var requirement: SecRequirement?
            let text = "identifier \"\(candidate.identifier)\" and cdhash H\"\(candidate.cdhash)\""
            guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess,
                  let requirement,
                  SecCodeCheckValidity(guest, [], requirement) == errSecSuccess else { continue }
            // Dynamic identity does not validate every sealed resource. Validate the installed bundle too; the
            // signed host separately hashes the exact page bytes before serving them, closing load/restore races.
            var staticCode: SecStaticCode?
            guard SecCodeCopyStaticCode(guest, [], &staticCode) == errSecSuccess, let staticCode,
                  SecStaticCodeCheckValidity(staticCode, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess,
                  SecCodeCheckValidity(guest, [], requirement) == errSecSuccess else { continue }
            accepted = true
            break
        }
        guard accepted else { return false }
        var information: CFDictionary?
        let flags = SecCSFlags(rawValue: kSecCSSigningInformation | kSecCSDynamicInformation)
        // This API accepts either SecCode or SecStaticCode in C, but Swift imports only the latter. Keep the
        // dynamic object: copying its static code here would discard the kernel status information we require.
        let dynamicCode = unsafeBitCast(guest, to: SecStaticCode.self)
        guard SecCodeCopySigningInformation(dynamicCode, flags, &information) == errSecSuccess,
              let info = information as? [String: Any],
              let signedFlags = info[kSecCodeInfoFlags as String] as? NSNumber,
              signedFlags.uint32Value & 0x10000 != 0, // CS_RUNTIME
              let status = info[kSecCodeInfoStatus as String] as? NSNumber,
              status.uint32Value & 1 != 0,             // CS_VALID
              status.uint32Value & 0x10000000 == 0     // CS_DEBUGGED
        else { return false }
        // These hosts need no entitlements. Reject injection/debugging exceptions rather than silently accepting
        // a future entitlement that weakens the signed process boundary.
        if let entitlements = info[kSecCodeInfoEntitlementsDict as String] as? [String: Any], !entitlements.isEmpty {
            return false
        }
        guard let after = try? PeerIdentity.info(process.pid), process.matches(after),
              let afterPath = PeerIdentity.path(process.pid), LauncherCheck.realPath(afterPath) == executable else { return false }
        return true
    }

    private static func validHash(_ value: String) -> Bool {
        value.count == 40 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

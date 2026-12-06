import Darwin
import Foundation
import Security

/// Where this helper is installed and what it trusts there (docs/electron-app.md §3, §5, §8.2). Shared by the
/// launcher check (Launcher.swift) and the window attestation (WindowTrust.swift):
///
/// - The installation is derived from the helper's own real path only, never from a request or the environment:
///   `BUNDLE/Contents/Helpers/locket-helper` with BUNDLE named `Locket.app` (release), or
///   `<repo>/native/helper/bin/locket-helper` (the dev build). Anything else is no installation.
/// - The release flavour (build.sh --release, `-D LS_RELEASE`: the helper scripts/build-app.mjs bundles) knows the
///   release layout only, so a copy of it placed in a `<x>/native/helper/bin/` is no installation; the dev flavour
///   (native/helper/bin) knows both.
/// - TEAM is the Apple Team ID compiled in by build.sh (SigningTeam.swift); an ad hoc build has none, and then nothing
///   that needs a code-signing requirement can pass, with one dev-only exception: the dev flavour without TEAM may
///   carry the ad hoc dev app's CDHash (SigningTeam.devWindowCDHash, §8.2), which only the dev window candidate uses
///   (WindowTrust.signature); the release flavour has no such path. A compiled value that is not 10 uppercase
///   alphanumerics (TEAM) or 40 lowercase hex digits (the CDHash) counts as none (fail closed).
/// - A running process is valid when, by its audit token or pid: it satisfies `anchor apple generic and certificate
///   leaf[subject.OU] = "TEAM" and identifier "ID"`, its signature has the hardened runtime (CS_RUNTIME), the kernel
///   still holds it valid (CS_VALID) and not debugged (CS_DEBUGGED), and its entitlements are exactly the allowed set of
///   its kind: the app `com.apple.security.cs.allow-jit`; the bundled node the same on arm64, and on x86_64 also
///   `com.apple.security.cs.allow-unsigned-executable-memory` (the official x64 Node's V8 does not use MAP_JIT and
///   aborts without it; native/spike-electron/README.md). The approval helper has an empty entitlement set.
enum Installation: Equatable {
    case release(bundle: String)
    case development(repo: String)

    static let appName = "Locket.app"
    static let helperName = "locket-helper"

    #if LS_RELEASE
    static let flavor = "release"
    #else
    static let flavor = "development"
    #endif

    static func of(helper: String) -> Installation? {
        let bin = (helper as NSString).deletingLastPathComponent
        guard (helper as NSString).lastPathComponent == helperName else { return nil }
        let release = "/\(appName)/Contents/Helpers"
        if bin.hasSuffix(release) { return .release(bundle: String(bin.dropLast("/Contents/Helpers".count))) }
        #if !LS_RELEASE
        let dev = "/native/helper/bin"
        if bin.hasSuffix(dev) {
            let repo = String(bin.dropLast(dev.count))
            return repo.isEmpty ? nil : .development(repo: repo)
        }
        #endif
        return nil
    }

    // MARK: release layout (§3)

    static func node(_ bundle: String) -> String { bundle + "/Contents/Helpers/node" }
    static func cliEntry(_ bundle: String) -> String { bundle + "/Contents/Resources/cli/dist/cli/main.js" }
    static func agentEntry(_ bundle: String) -> String { bundle + "/Contents/Resources/cli/dist/agent/main.js" }
    static func appExecutable(_ bundle: String) -> String { bundle + "/Contents/MacOS/Locket" }

    // MARK: dev layout (§8.2)

    static func devAgentEntry(_ repo: String) -> String { repo + "/dist/agent/main.js" }
    static func devAgentSource(_ repo: String) -> String { repo + "/src/agent/main.ts" }
    static func devLoader(_ repo: String) -> String { repo + "/node_modules/tsx/dist/loader.mjs" }
    static func devAppExecutable(_ repo: String) -> String {
        repo + "/.tmp-dist/electron-dev/Locket Dev.app/Contents/MacOS/Electron"
    }
    static func devBuild(_ repo: String) -> String { repo + "/.tmp-dist/electron-dev/build" }

    static let nodeIdentifier = "com.locket.node"
    static let appIdentifier = "com.locket.app"
    static let devAppIdentifier = "com.locket.app.dev"
}

enum CodeSigning {
    /// TEAM, when one was compiled in and is well-formed.
    static var team: String? { validTeam(SigningTeam.team) }

    static func validTeam(_ t: String?) -> String? {
        guard let t, t.utf8.count == 10,
              t.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) }) else { return nil }
        return t
    }

    static func requirementText(identifier: String, team: String) -> String {
        "anchor apple generic and certificate leaf[subject.OU] = \"\(team)\" and identifier \"\(identifier)\""
    }

    static func requirement(identifier: String, team: String) -> SecRequirement? {
        requirement(requirementText(identifier: identifier, team: team))
    }

    static func requirement(_ text: String) -> SecRequirement? {
        var requirement: SecRequirement?
        guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess else { return nil }
        return requirement
    }

    /// The app's and its helper apps' entitlements (packaging/entitlements/app.plist), exactly.
    static let appEntitlements: [String: Bool] = ["com.apple.security.cs.allow-jit": true]

    #if !LS_RELEASE
    // MARK: the dev app's code-hash pin (dev flavour without TEAM only, §8.2)

    /// The ad hoc dev app's CDHash compiled in by build.sh, when it is 40 lowercase hex digits; nil otherwise.
    static var devWindowPin: String? { validCDHash(SigningTeam.devWindowCDHash) }

    static func validCDHash(_ h: String?) -> String? {
        guard let h, h.utf8.count == 40,
              h.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        return h
    }

    static func pinRequirementText(identifier: String, cdhash: String) -> String {
        "identifier \"\(identifier)\" and cdhash H\"\(cdhash)\""
    }

    /// The ad hoc dev app's entitlements (packaging/entitlements/app-dev-adhoc.plist), exactly: under the hardened
    /// runtime, an ad hoc Electron loads its own framework only without library validation (no Team ID to match).
    static let devAdhocEntitlements: [String: Bool] = [
        "com.apple.security.cs.allow-jit": true, "com.apple.security.cs.disable-library-validation": true,
    ]
    #endif
    /// The bundled node's (packaging/entitlements/node.plist, node-x64.plist for x86_64), exactly.
    #if arch(x86_64)
    static let nodeEntitlements: [String: Bool] = [
        "com.apple.security.cs.allow-jit": true, "com.apple.security.cs.allow-unsigned-executable-memory": true,
    ]
    #else
    static let nodeEntitlements: [String: Bool] = ["com.apple.security.cs.allow-jit": true]
    #endif

    /// Exactly the allowed keys, each a CFBoolean of the allowed value. nil (no entitlements) is refused.
    static func entitlementsAllowed(_ entitlements: [String: Any]?, allowed: [String: Bool]) -> Bool {
        guard let entitlements, entitlements.count == allowed.count else { return false }
        for (key, want) in allowed {
            guard let value = entitlements[key], CFGetTypeID(value as CFTypeRef) == CFBooleanGetTypeID(),
                  (value as? Bool) == want else { return false }
        }
        return true
    }

    // Kernel code-signing flags (xnu osfmk/kern/cs_blobs.h).
    static let csValid: UInt32 = 0x1
    static let csRuntime: UInt32 = 0x10000
    static let csDebugged: UInt32 = 0x10000000

    enum Guest {
        case pid(Int32)
        case audit(Data)
    }

    /// The running process, valid against `requirement` with the flags of the header and exactly the `allowed`
    /// entitlements; nil otherwise. The caller re-checks the process identity (uniqueid, pidversion) before and after.
    static func validGuest(_ guest: Guest, requirement: SecRequirement, entitlements allowed: [String: Bool]) -> SecCode? {
        let attributes: [String: Any]
        switch guest {
        case .pid(let pid): attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)]
        case .audit(let data): attributes = [kSecGuestAttributeAudit as String: data]
        }
        var code: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &code) == errSecSuccess,
              let code, SecCodeCheckValidity(code, [], requirement) == errSecSuccess else { return nil }
        var information: CFDictionary?
        let flags = SecCSFlags(rawValue: kSecCSSigningInformation | kSecCSDynamicInformation)
        // This API accepts either SecCode or SecStaticCode in C, but Swift imports only the latter. Keep the
        // dynamic object: copying its static code here would discard the kernel status information we require.
        let dynamicCode = unsafeBitCast(code, to: SecStaticCode.self)
        guard SecCodeCopySigningInformation(dynamicCode, flags, &information) == errSecSuccess,
              let info = information as? [String: Any],
              let signedFlags = info[kSecCodeInfoFlags as String] as? NSNumber,
              signedFlags.uint32Value & csRuntime != 0,
              let status = info[kSecCodeInfoStatus as String] as? NSNumber,
              status.uint32Value & csValid != 0,
              status.uint32Value & csDebugged == 0,
              entitlementsAllowed(info[kSecCodeInfoEntitlementsDict as String] as? [String: Any] ?? [:], allowed: allowed)
        else { return nil }
        return code
    }

    /// The static check of the app bundle, per request (§5.1, §5.2): the requirement, the main executable's seal and
    /// every sealed resource of the bundle (app.asar, Resources/cli, the Info.plist with ElectronAsarIntegrity), nested
    /// code by its recorded identity. Measured at 13-23 ms on the ad hoc packaged app (native/spike-electron/README.md),
    /// within the 50 ms bound; validating nested code too (kSecCSCheckNestedCode) takes ~850 ms and is left to asar
    /// integrity and the kernel's page checks.
    static let staticFlags = SecCSFlags(rawValue: kSecCSStrictValidate)

    /// The on-disk code of `code` satisfies `requirement` and is valid under staticFlags.
    static func staticallyValid(_ code: SecCode, requirement: SecRequirement) -> Bool {
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return false }
        return SecStaticCodeCheckValidity(staticCode, staticFlags, requirement) == errSecSuccess
    }

    /// `bundle` on disk is the app of TEAM (`com.locket.app`) and valid under staticFlags.
    static func bundleValid(_ bundle: String, team: String) -> Bool {
        var staticCode: SecStaticCode?
        guard let requirement = requirement(identifier: Installation.appIdentifier, team: team),
              SecStaticCodeCreateWithPath(URL(fileURLWithPath: bundle) as CFURL, [], &staticCode) == errSecSuccess,
              let staticCode else { return false }
        return SecStaticCodeCheckValidity(staticCode, staticFlags, requirement) == errSecSuccess
    }
}

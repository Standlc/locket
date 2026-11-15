import Foundation
import Security
import CryptoKit
import LocalAuthentication

struct SpikeError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

func out(_ s: String) {
    print(s)
    fflush(stdout)
}

func errOut(_ s: String) {
    FileHandle.standardError.write(Data((s + "\n").utf8))
}

func osStatusText(_ status: OSStatus) -> String {
    if let msg = SecCopyErrorMessageString(status, nil) as String? { return msg }
    return "unknown"
}

func fmtStatus(_ status: OSStatus) -> String {
    "OSStatus \(status) (\(osStatusText(status)))"
}

/// Turn any thrown error into one line that includes the raw numeric codes,
/// so the README can record exact OSStatus / LAError values.
func describeError(_ e: Error) -> String {
    if let ck = e as? CryptoKitError {
        switch ck {
        case .underlyingCoreCryptoError(let code):
            return "CryptoKitError.underlyingCoreCryptoError(\(code)) -> \(fmtStatus(OSStatus(code)))"
        default:
            return "CryptoKitError: \(ck)"
        }
    }
    if let la = e as? LAError {
        return "LAError code=\(la.code.rawValue) (\(la.localizedDescription))"
    }
    let ns = e as NSError
    var s = "\(e)"
    s += " [domain=\(ns.domain) code=\(ns.code)]"
    if ns.domain == NSOSStatusErrorDomain {
        s += " -> \(fmtStatus(OSStatus(ns.code)))"
    }
    return s
}

func writeFile0600(_ path: String, _ data: Data) throws {
    let fm = FileManager.default
    if fm.fileExists(atPath: path) { try fm.removeItem(atPath: path) }
    guard fm.createFile(atPath: path, contents: data, attributes: [.posixPermissions: 0o600]) else {
        throw SpikeError("could not write \(path)")
    }
    try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
}

func readFile(_ path: String) throws -> Data {
    guard let d = FileManager.default.contents(atPath: path) else {
        throw SpikeError("could not read \(path)")
    }
    return d
}

func b64(_ d: Data) -> String { d.base64EncodedString() }

/// `spike info`: who am I, how am I signed, do I have a TTY. Useful when the
/// user re-runs the spike from launchd / nohup or with a Developer ID signature.
func printProcessInfo() {
    out("pid: \(getpid())")
    out("executable: \(Bundle.main.executablePath ?? "?")")
    out("isatty stdin=\(isatty(0) == 1) stdout=\(isatty(1) == 1) stderr=\(isatty(2) == 1)")
    out("SecureEnclave.isAvailable: \(SecureEnclave.isAvailable)")

    var code: SecCode?
    var st = SecCodeCopySelf([], &code)
    guard st == errSecSuccess, let code else {
        out("SecCodeCopySelf -> \(fmtStatus(st))"); return
    }
    var staticCode: SecStaticCode?
    st = SecCodeCopyStaticCode(code, [], &staticCode)
    guard st == errSecSuccess, let staticCode else {
        out("SecCodeCopyStaticCode -> \(fmtStatus(st))"); return
    }
    var infoCF: CFDictionary?
    st = SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &infoCF)
    guard st == errSecSuccess, let info = infoCF as? [String: Any] else {
        out("SecCodeCopySigningInformation -> \(fmtStatus(st))"); return
    }
    let ident = info[kSecCodeInfoIdentifier as String] as? String ?? "(none)"
    let team = info[kSecCodeInfoTeamIdentifier as String] as? String ?? "(none)"
    let flags = info[kSecCodeInfoFlags as String] as? UInt32 ?? 0
    let adhoc = (flags & 0x0002) != 0 // kSecCodeSignatureAdhoc (CSCommon.h)
    out("codesign identifier: \(ident)")
    out("codesign team id: \(team)")
    out("codesign flags: 0x\(String(flags, radix: 16)) adhoc=\(adhoc)")
    if let ents = info[kSecCodeInfoEntitlementsDict as String] as? [String: Any], !ents.isEmpty {
        out("entitlements: \(ents)")
    } else {
        out("entitlements: (none)")
    }
    st = SecStaticCodeCheckValidity(staticCode, [], nil)
    out("SecStaticCodeCheckValidity -> \(fmtStatus(st))")
}

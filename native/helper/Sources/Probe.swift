import Foundation
import CoreGraphics
import CryptoKit
import LocalAuthentication

/// `available`: what this Mac and this login session can do. Never prompts.
enum Probe {
    /// Set in the session dictionary while the console's screen is locked
    /// (absent otherwise). `kCGSessionOnConsoleKey` stays true meanwhile.
    static let screenLockedKey = "CGSSessionScreenIsLocked"

    static func run() -> JSONValue {
        Response.available(se: SecureEnclave.isAvailable, biometry: biometry(), gui: hasConsoleGUISession())
    }

    /// `touchID` / `other` only when biometrics can be evaluated right now
    /// (hardware present, enrolled, not locked out, lid open); else `none`.
    /// The `se` path still works without biometry: `.userPresence` falls back
    /// to the login password in the system sheet.
    static func biometry() -> String {
        let context = LAContext()
        defer { context.invalidate() }
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
            return "none"
        }
        switch context.biometryType {
        case .touchID: return "touchID"
        case .none: return "none"
        default: return "other"
        }
    }

    /// A WindowServer session that is on the console with its screen
    /// unlocked: the only situation in which a panel can be seen by, and
    /// answered by, the person sitting at this Mac. A locked screen counts as
    /// no GUI (`no_gui`), so the agent falls back to the passphrase instead of
    /// putting a panel behind the lock screen.
    static func hasConsoleGUISession() -> Bool {
        guiAvailable(session: CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    /// Pure: on the console and not locked. Missing keys count as false.
    static func guiAvailable(session: [String: Any]?) -> Bool {
        guard let session else { return false }
        let onConsole = (session[kCGSessionOnConsoleKey] as? Bool) ?? false
        let locked = (session[screenLockedKey] as? Bool) ?? false
        return onConsole && !locked
    }
}

/// `debug-session` (hidden, for test.sh and diagnosis; never shows UI): the
/// GUI decision of `available` / `se-agree` for a given session dictionary
/// (`{"session": {"kCGSSessionOnConsoleKey": true, "CGSSessionScreenIsLocked": true}}`),
/// or for the live session when `session` is absent.
enum DebugSession {
    struct Request: Decodable {
        let session: [String: Bool]?
    }

    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let session: [String: Any]?
        if let given = req.session {
            session = given
        } else {
            session = CGSessionCopyCurrentDictionary() as? [String: Any]
        }
        let onConsole = (session?[kCGSessionOnConsoleKey] as? Bool) ?? false
        let locked = (session?[Probe.screenLockedKey] as? Bool) ?? false
        return .object([
            (Key.type, .string(ResponseType.session)),
            (Key.gui, .bool(Probe.guiAvailable(session: session))),
            (Key.onConsole, .bool(onConsole)),
            (Key.screenLocked, .bool(locked)),
        ])
    }
}

/// `debug-classify` (hidden, for test.sh; never shows UI): how an error from
/// LocalAuthentication / CryptoTokenKit / Security with this domain and code
/// is reported by `se-agree`: `cancelled` (denied/cancelled) or an error code.
/// `underlying` nests errors the way the frameworks wrap them: one becomes
/// NSUnderlyingErrorKey, several NSMultipleUnderlyingErrorsKey.
enum DebugClassify {
    struct Request: Decodable {
        let domain: String
        let code: Int
        let underlying: [Request]?
    }

    static func error(_ req: Request) -> NSError {
        let inner = (req.underlying ?? []).map(error)
        var info: [String: Any] = [:]
        if inner.count == 1 { info[NSUnderlyingErrorKey] = inner[0] }
        if inner.count > 1 { info[NSMultipleUnderlyingErrorsKey] = inner }
        return NSError(domain: req.domain, code: req.code, userInfo: info)
    }

    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let result: String
        switch AuthErrors.classify(error(req)) {
        case .cancelled: result = "cancelled"
        case .failed(let code, _): result = code.rawValue
        }
        return .object([
            (Key.type, .string(ResponseType.classified)),
            (Key.result, .string(result)),
        ])
    }
}

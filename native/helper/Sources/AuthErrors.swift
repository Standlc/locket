import Foundation
import CryptoKit
import LocalAuthentication
import Security

/// How a failed Secure Enclave key agreement is reported.
enum AgreementFailure: Sendable {
    /// The system sheet was cancelled by the user or by this process (timeout,
    /// the agent's SIGTERM). Not by the system: `systemCancel` (focus moved,
    /// screen locked) is `auth_failed`, so the agent falls back to the
    /// passphrase instead of reporting a denial nobody made.
    case cancelled
    case failed(code: ErrorCode, message: String)

    var error: HelperError? {
        if case .failed(let code, let message) = self { return HelperError(code, message) }
        return nil
    }
}

/// Classifies errors from LocalAuthentication / CryptoKit / CryptoTokenKit /
/// Security. Depending on the OS release, a cancelled sheet surfaces as an
/// LAError, a CryptoTokenKit error or errSecUserCanceled, possibly wrapped as
/// an underlying error, so the whole chain is inspected.
enum AuthErrors {
    static let localAuthenticationDomain = "com.apple.LocalAuthentication" // LAErrorDomain
    static let cryptoTokenKitDomain = "CryptoTokenKit"                     // TKErrorDomain
    static let tkCanceledByUser = -4                                       // TKError.Code.canceledByUser
    static let tkAuthenticationFailed = -5                                 // TKError.Code.authenticationFailed
    static let tkAuthenticationNeeded = -9                                 // TKError.Code.authenticationNeeded

    static func classify(_ error: any Error) -> AgreementFailure {
        let chain = errorChain(error)
        // The system closing the sheet (focus moved, screen locked) wins wherever it sits in the chain: an outer
        // CryptoTokenKit or OSStatus "cancelled" wrapping it is not a user's decision, and must not end in `denied`.
        for e in chain where e.domain == localAuthenticationDomain && e.code == LAError.Code.systemCancel.rawValue {
            return .failed(code: .authFailed, message: "authentication failed: \(laName(e.code)) (\(e.code))")
        }
        for e in chain {
            switch (e.domain, e.code) {
            case (localAuthenticationDomain, LAError.Code.userCancel.rawValue),
                 (localAuthenticationDomain, LAError.Code.appCancel.rawValue),
                 (cryptoTokenKitDomain, tkCanceledByUser),
                 (NSOSStatusErrorDomain, Int(errSecUserCanceled)):
                return .cancelled
            default:
                continue
            }
        }
        for e in chain {
            if e.domain == localAuthenticationDomain {
                // Includes systemCancel: the system closed the sheet (another app took focus, the screen locked).
                return .failed(code: .authFailed, message: "authentication failed: \(laName(e.code)) (\(e.code))")
            }
            if e.domain == cryptoTokenKitDomain, e.code == tkAuthenticationFailed || e.code == tkAuthenticationNeeded {
                return .failed(code: .authFailed, message: "authentication failed: CryptoTokenKit \(e.code)")
            }
            if e.domain == NSOSStatusErrorDomain, e.code == Int(errSecAuthFailed) || e.code == Int(errSecInteractionNotAllowed) {
                return .failed(code: .authFailed, message: "authentication failed: OSStatus \(e.code)")
            }
        }
        return .failed(code: .agreementFailed, message: "key agreement failed: \(describe(error))")
    }

    /// One line with domain and numeric code, for messages and stderr. Error
    /// descriptions from these frameworks never contain key material.
    static func describe(_ error: any Error) -> String {
        if let ck = error as? CryptoKitError {
            return "CryptoKitError.\(ck)"
        }
        return errorChain(error).map { e in
            e.domain == localAuthenticationDomain ? "\(e.domain) \(e.code) \(laName(e.code))" : "\(e.domain) \(e.code)"
        }.joined(separator: " <- ")
    }

    private static func errorChain(_ error: any Error) -> [NSError] {
        var out: [NSError] = []
        var queue: [NSError] = [error as NSError]
        while let e = queue.first, out.count < 8 {
            queue.removeFirst()
            out.append(e)
            if let u = e.userInfo[NSUnderlyingErrorKey] as? NSError { queue.append(u) }
            if let many = e.userInfo[NSMultipleUnderlyingErrorsKey] as? [NSError] { queue.append(contentsOf: many) }
        }
        return out
    }

    private static func laName(_ code: Int) -> String {
        switch LAError.Code(rawValue: code) {
        case .authenticationFailed: return "authenticationFailed"
        case .userCancel: return "userCancel"
        case .userFallback: return "userFallback"
        case .systemCancel: return "systemCancel"
        case .passcodeNotSet: return "passcodeNotSet"
        case .biometryNotAvailable: return "biometryNotAvailable"
        case .biometryNotEnrolled: return "biometryNotEnrolled"
        case .biometryLockout: return "biometryLockout"
        case .appCancel: return "appCancel"
        case .invalidContext: return "invalidContext"
        case .notInteractive: return "notInteractive"
        default: return "LAError"
        }
    }
}

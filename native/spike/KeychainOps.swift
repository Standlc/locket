import Foundation
import LocalAuthentication
import Security

/// Data-protection keychain spike (kSecUseDataProtectionKeychain = true).
/// Expected failure mode for an unentitled binary: -34018 errSecMissingEntitlement.
enum KC {
    static let service = "load-secrets-spike"

    static func baseQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    /// presence=true  -> kSecAttrAccessControl with .userPresence (kc-write)
    /// presence=false -> plain kSecAttrAccessible only           (kc-write-plain)
    /// Both are SecItemAdd only; neither should prompt.
    static func write(account: String, presence: Bool) -> Int32 {
        var q = baseQuery(account: account)
        q[kSecValueData as String] = Data("spike-secret-for-\(account)".utf8)
        if presence {
            var cfErr: Unmanaged<CFError>?
            guard let ac = SecAccessControlCreateWithFlags(
                kCFAllocatorDefault,
                kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                [.userPresence],
                &cfErr
            ) else {
                let e = cfErr?.takeRetainedValue()
                out("SecAccessControlCreateWithFlags failed: \(e.map { "\($0)" } ?? "nil")")
                return 1
            }
            q[kSecAttrAccessControl as String] = ac
        } else {
            q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        let status = SecItemAdd(q as CFDictionary, nil)
        out("SecItemAdd(dataProtection=true, accessControl=\(presence ? ".userPresence" : "none"), account=\(account)) -> \(fmtStatus(status))")
        return status == errSecSuccess ? 0 : 1
    }

    /// INTERACTIVE if the item has an access control: the system sheet appears.
    static func read(account: String) -> Int32 {
        var q = baseQuery(account: account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        let ctx = LAContext()
        ctx.localizedReason = "load-secrets wants to read the spike keychain item"
        q[kSecUseAuthenticationContext as String] = ctx
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        out("SecItemCopyMatching(account=\(account)) -> \(fmtStatus(status))")
        if status == errSecSuccess, let d = result as? Data {
            out("value: \(String(decoding: d, as: UTF8.self))")
        }
        return status == errSecSuccess ? 0 : 1
    }

    /// Cleanup. LAContext.interactionNotAllowed so this can never pop a sheet;
    /// if it would have, we see -25308 errSecInteractionNotAllowed instead.
    static func delete(account: String) -> Int32 {
        var q = baseQuery(account: account)
        let ctx = LAContext()
        ctx.interactionNotAllowed = true
        q[kSecUseAuthenticationContext as String] = ctx
        let status = SecItemDelete(q as CFDictionary)
        out("SecItemDelete(account=\(account)) -> \(fmtStatus(status))")
        return (status == errSecSuccess || status == errSecItemNotFound) ? 0 : 1
    }
}

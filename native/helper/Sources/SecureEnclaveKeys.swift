import Foundation
import CryptoKit
import LocalAuthentication
import Security

/// Secure Enclave key handling. The key blob (`dataRepresentation`) is stored
/// by the agent in the vault header; nothing here touches the keychain.
enum SecureEnclaveKeys {
    /// Upper bound for `key_blob`. Real blobs are a few hundred bytes.
    static let maxBlobBytes = 8 * 1024

    /// `se-create`: a P-256 key-agreement key in the Secure Enclave whose
    /// private-key use requires user presence (Touch ID or login password).
    /// Creating it never prompts.
    static func create() throws -> JSONValue {
        guard SecureEnclave.isAvailable else {
            throw HelperError(.seUnavailable, "this Mac has no Secure Enclave")
        }
        var cfError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            [.privateKeyUsage, .userPresence],
            &cfError
        ) else {
            let code = cfError.map { CFErrorGetCode($0.takeRetainedValue()) } ?? 0
            throw HelperError(.accessControl, "SecAccessControlCreateWithFlags failed (code \(code))")
        }
        let key: SecureEnclave.P256.KeyAgreement.PrivateKey
        do {
            key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
        } catch {
            throw HelperError(.seCreateFailed, "Secure Enclave key creation failed: \(AuthErrors.describe(error))")
        }
        let publicKey = key.publicKey.x963Representation
        guard publicKey.count == 65, publicKey.first == 0x04 else {
            throw HelperError(.internalError, "unexpected public key encoding (\(publicKey.count) bytes)")
        }
        return Response.seKey(blob: key.dataRepresentation, publicKey: publicKey)
    }

    /// Reloads a key blob bound to `context`. Loading does not prompt; the
    /// key agreement that follows does.
    static func load(blob: Data, context: LAContext) throws -> SecureEnclave.P256.KeyAgreement.PrivateKey {
        guard SecureEnclave.isAvailable else {
            throw HelperError(.seUnavailable, "this Mac has no Secure Enclave")
        }
        do {
            return try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: blob, authenticationContext: context)
        } catch {
            throw HelperError(.badKeyBlob, "the Secure Enclave rejected key_blob: \(AuthErrors.describe(error))")
        }
    }

    /// The 32-byte X coordinate of the ECDH point (docs/m2-design.md §2),
    /// identical to Node's `ecdh.computeSecret(peer)`.
    static func rawBytes(of secret: SharedSecret) throws -> Data {
        let bytes = secret.withUnsafeBytes { Data($0) }
        guard bytes.count == 32 else {
            throw HelperError(.internalError, "unexpected shared secret length \(bytes.count)")
        }
        return bytes
    }
}

/// `test-agree`: software ECDH with a caller-supplied scalar. No UI, no
/// Secure Enclave. Exists only so Node can check byte compatibility.
enum TestAgree {
    struct Request: Decodable {
        let privateKey: String
        let peerPublicKey: String

        enum CodingKeys: String, CodingKey {
            case privateKey = "private_key"
            case peerPublicKey = "peer_public_key"
        }
    }

    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let key = try Field.p256PrivateKey(req.privateKey, field: "private_key")
        let peer = try Field.p256PublicKey(req.peerPublicKey, field: "peer_public_key")
        let secret: SharedSecret
        do {
            secret = try key.sharedSecretFromKeyAgreement(with: peer)
        } catch {
            throw HelperError(.agreementFailed, "key agreement failed: \(AuthErrors.describe(error))")
        }
        return Response.testShared(secret: try SecureEnclaveKeys.rawBytes(of: secret))
    }
}

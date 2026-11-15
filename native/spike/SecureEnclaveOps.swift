import Foundation
import CryptoKit
import LocalAuthentication
import Security

/// Secure Enclave spike. The key blob (`dataRepresentation`) is stored in a
/// file we own, not in the keychain. ECIES = ephemeral P-256 ECDH + HKDF-SHA256
/// + AES-256-GCM, all CryptoKit.
///
/// Ciphertext file layout:
///   [65 bytes ephemeral public key, X9.63 uncompressed]
///   [12 bytes AES-GCM nonce]
///   [N bytes ciphertext]
///   [16 bytes GCM tag]
enum SE {
    static let plaintext = "vault-key-test-32-bytes-xxxxxxxx"
    static let hkdfSalt = Data("load-secrets-spike-v0".utf8)

    static func available() {
        out("SecureEnclave.isAvailable = \(SecureEnclave.isAvailable)")
    }

    static func accessControl(presence: Bool) throws -> SecAccessControl {
        var flags: SecAccessControlCreateFlags = [.privateKeyUsage]
        if presence { flags.insert(.userPresence) }
        var cfErr: Unmanaged<CFError>?
        guard let ac = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            flags,
            &cfErr
        ) else {
            let e = cfErr?.takeRetainedValue()
            throw SpikeError("SecAccessControlCreateWithFlags failed: \(e.map { "\($0)" } ?? "nil")")
        }
        return ac
    }

    static func create(blobPath: String, presence: Bool) throws {
        guard SecureEnclave.isAvailable else { throw SpikeError("SecureEnclave.isAvailable == false") }
        let ac = try accessControl(presence: presence)
        out("creating SecureEnclave.P256.KeyAgreement.PrivateKey presence=\(presence) ...")
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: ac)
        try writeFile0600(blobPath, key.dataRepresentation)
        out("ok: blob \(blobPath) (\(key.dataRepresentation.count) bytes, mode 0600)")
        out("public key (x963 base64): \(b64(key.publicKey.x963Representation))")
    }

    static func derive(_ shared: SharedSecret, ephemeral: P256.KeyAgreement.PublicKey, recipient: P256.KeyAgreement.PublicKey) -> SymmetricKey {
        shared.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: hkdfSalt,
            sharedInfo: ephemeral.x963Representation + recipient.x963Representation,
            outputByteCount: 32
        )
    }

    /// ECIES encrypt `plaintext` to `recipient`. Pure software, never prompts.
    static func eciesEncrypt(to recipient: P256.KeyAgreement.PublicKey) throws -> (ct: Data, ctLen: Int) {
        let eph = P256.KeyAgreement.PrivateKey()
        let shared = try eph.sharedSecretFromKeyAgreement(with: recipient)
        let sym = derive(shared, ephemeral: eph.publicKey, recipient: recipient)
        let box = try AES.GCM.seal(Data(plaintext.utf8), using: sym)
        var ct = Data()
        ct.append(eph.publicKey.x963Representation)
        ct.append(contentsOf: box.nonce)
        ct.append(box.ciphertext)
        ct.append(box.tag)
        return (ct, box.ciphertext.count)
    }

    /// ECIES decrypt. `agree` is the only step that touches the private key
    /// (and therefore the only step that can prompt when it is an SE key).
    static func eciesDecrypt(
        _ ct: Data,
        recipient: P256.KeyAgreement.PublicKey,
        agree: (P256.KeyAgreement.PublicKey) throws -> SharedSecret
    ) throws -> String {
        let bytes = [UInt8](ct)
        guard bytes.count >= 65 + 12 + 16 else { throw SpikeError("ciphertext file too short (\(bytes.count) bytes)") }
        let ephPub = try P256.KeyAgreement.PublicKey(x963Representation: Data(bytes[0..<65]))
        let nonce = try AES.GCM.Nonce(data: Data(bytes[65..<77]))
        let ciphertext = Data(bytes[77..<(bytes.count - 16)])
        let tag = Data(bytes[(bytes.count - 16)...])

        let shared = try agree(ephPub)
        let sym = derive(shared, ephemeral: ephPub, recipient: recipient)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let pt = try AES.GCM.open(box, using: sym)
        return String(decoding: pt, as: UTF8.self)
    }

    /// Public-key-only operation: must never prompt.
    static func wrap(blobPath: String, outPath: String) throws {
        let blob = try readFile(blobPath)
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: blob)
        let recipient = key.publicKey
        out("loaded blob; recipient public key (x963 base64): \(b64(recipient.x963Representation))")
        let (ct, ctLen) = try eciesEncrypt(to: recipient)
        try writeFile0600(outPath, ct)
        out("ok: wrote \(ct.count) bytes to \(outPath) (65 eph pub + 12 nonce + \(ctLen) ct + 16 tag)")
    }

    /// Private-key operation: this is the one that triggers the system
    /// Touch ID / password sheet when the key has .userPresence.
    static func unwrap(blobPath: String, ctPath: String) throws {
        let blob = try readFile(blobPath)
        let ct = try readFile(ctPath)

        let ctx = LAContext()
        ctx.localizedReason = "load-secrets wants to unlock the vault"
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: blob, authenticationContext: ctx)
        out("loaded blob with LAContext; performing key agreement (expect system auth sheet) ...")
        let t0 = Date()
        let s = try eciesDecrypt(ct, recipient: key.publicKey) { ephPub in
            let shared = try key.sharedSecretFromKeyAgreement(with: ephPub)
            out("key agreement done after \(String(format: "%.2f", Date().timeIntervalSince(t0)))s")
            return shared
        }
        out("decrypted: \(s)")
        out(s == plaintext ? "ok: matches expected plaintext" : "MISMATCH: expected \(plaintext)")
    }

    /// Same ECIES code path with a software P-256 key, so a failure in the
    /// interactive se-unwrap can be attributed to the SE / auth layer and not
    /// to the framing or KDF code. Never prompts.
    static func eciesSelfTest() throws {
        let sw = P256.KeyAgreement.PrivateKey()
        let (ct, _) = try eciesEncrypt(to: sw.publicKey)
        let s = try eciesDecrypt(ct, recipient: sw.publicKey) { try sw.sharedSecretFromKeyAgreement(with: $0) }
        guard s == plaintext else { throw SpikeError("ECIES self-test MISMATCH: \(s)") }
        out("ok: ECIES software round trip (\(ct.count) bytes) decrypted to expected plaintext")

        // Tamper check: flip one ciphertext byte, expect authentication failure.
        var bad = ct
        bad[80] ^= 0x01
        do {
            _ = try eciesDecrypt(bad, recipient: sw.publicKey) { try sw.sharedSecretFromKeyAgreement(with: $0) }
            throw SpikeError("tampered ciphertext unexpectedly decrypted")
        } catch let e as CryptoKitError {
            out("ok: tampered ciphertext rejected (\(e))")
        }
    }
}

enum LA {
    static func available() {
        for (label, policy) in [
            ("deviceOwnerAuthentication", LAPolicy.deviceOwnerAuthentication),
            ("deviceOwnerAuthenticationWithBiometrics", LAPolicy.deviceOwnerAuthenticationWithBiometrics),
        ] {
            let ctx = LAContext()
            var nsErr: NSError?
            let ok = ctx.canEvaluatePolicy(policy, error: &nsErr)
            var line = "canEvaluatePolicy(.\(label)) = \(ok)"
            if let nsErr { line += " error=\(nsErr.domain) code=\(nsErr.code) (\(nsErr.localizedDescription))" }
            line += " biometryType=\(biometryName(ctx.biometryType))"
            out(line)
        }
    }

    static func biometryName(_ t: LABiometryType) -> String {
        switch t {
        case .none: return "none"
        case .touchID: return "touchID"
        case .faceID: return "faceID"
        case .opticID: return "opticID"
        @unknown default: return "unknown(\(t.rawValue))"
        }
    }
}

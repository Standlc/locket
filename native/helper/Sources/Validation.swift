import Foundation
import CryptoKit

/// Strict decoding of the binary and numeric fields of requests.
enum Field {
    /// Canonical standard base64 only: padded, no whitespace, no URL alphabet,
    /// and re-encoding must give back the exact input (rejects non-zero
    /// trailing bits). Node's `Buffer#toString('base64')` always satisfies this.
    static func base64(_ text: String, field: String, length: Int? = nil, maxLength: Int? = nil) throws -> Data {
        guard !text.isEmpty else {
            throw HelperError(.badBase64, "`\(field)` is empty")
        }
        guard let data = Data(base64Encoded: text), data.base64EncodedString() == text else {
            throw HelperError(.badBase64, "`\(field)` is not canonical base64")
        }
        if let length, data.count != length {
            throw HelperError(.badLength, "`\(field)` must decode to \(length) bytes, got \(data.count)")
        }
        if let maxLength, data.count > maxLength {
            throw HelperError(.badLength, "`\(field)` must decode to at most \(maxLength) bytes, got \(data.count)")
        }
        return data
    }

    /// X9.63 uncompressed P-256 public key: exactly 65 bytes, 0x04 || X || Y,
    /// and a point on the curve.
    static func p256PublicKey(_ text: String, field: String) throws -> P256.KeyAgreement.PublicKey {
        let raw = try base64(text, field: field, length: 65)
        guard raw.first == 0x04 else {
            throw HelperError(.badPublicKey, "`\(field)` is not an uncompressed X9.63 point (first byte must be 0x04)")
        }
        do {
            return try P256.KeyAgreement.PublicKey(x963Representation: raw)
        } catch {
            throw HelperError(.badPublicKey, "`\(field)` is not a point on P-256")
        }
    }

    /// Raw 32-byte big-endian P-256 scalar in [1, n-1].
    static func p256PrivateKey(_ text: String, field: String) throws -> P256.KeyAgreement.PrivateKey {
        var raw = try base64(text, field: field, length: 32)
        defer { raw.resetBytes(in: 0..<raw.count) }
        do {
            return try P256.KeyAgreement.PrivateKey(rawRepresentation: raw)
        } catch {
            throw HelperError(.badPrivateKey, "`\(field)` is not a valid P-256 private scalar")
        }
    }

    /// A finite number in (0, max]; `nil` means "use the default".
    static func seconds(_ value: Double?, field: String, default def: Double, max: Double) throws -> Double {
        guard let value else { return def }
        guard value.isFinite, value > 0, value <= max else {
            throw HelperError(.badRequest, "`\(field)` must be a number greater than 0 and at most \(Int(max))")
        }
        return value
    }

    /// Bounded string length, counted in Characters (never more than the
    /// UTF-16 length a JavaScript caller sees).
    static func text(_ value: String, field: String, max: Int, allowEmpty: Bool = true) throws -> String {
        if !allowEmpty && value.isEmpty {
            throw HelperError(.badRequest, "`\(field)` must not be empty")
        }
        if value.count > max {
            throw HelperError(.badRequest, "`\(field)` must be at most \(max) characters")
        }
        return value
    }

    static let maxMarkerSpecs = 32
    static let maxMarkerSpecBytes = 256

    /// `peer` marker specs (ARCHITECTURE §12.2): at most 32, each `NAME` (`[A-Za-z_][A-Za-z0-9_]*`, present) or
    /// `NAME=VALUE` (exactly equal; VALUE without control characters, as helper.ts MARKER_SPEC_RE), 256 bytes at
    /// most. Duplicates are dropped (first one kept).
    static func markerSpecs(_ specs: [String], field: String) throws -> [String] {
        guard specs.count <= maxMarkerSpecs else {
            throw HelperError(.badRequest, "`\(field)` must have at most \(maxMarkerSpecs) items")
        }
        var out: [String] = []
        for (i, spec) in specs.enumerated() {
            guard isMarkerSpec(spec) else {
                throw HelperError(.badRequest, "`\(field)[\(i)]` is not a marker spec (NAME or NAME=VALUE, at most \(maxMarkerSpecBytes) bytes)")
            }
            if !out.contains(spec) { out.append(spec) }
        }
        return out
    }

    static func isMarkerSpec(_ spec: String) -> Bool {
        let bytes = Array(spec.utf8)
        guard !bytes.isEmpty, bytes.count <= maxMarkerSpecBytes else { return false }
        func nameStart(_ b: UInt8) -> Bool { (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) || b == 0x5F }
        func nameByte(_ b: UInt8) -> Bool { nameStart(b) || (b >= 0x30 && b <= 0x39) }
        guard nameStart(bytes[0]) else { return false }
        var i = 1
        while i < bytes.count && nameByte(bytes[i]) { i += 1 }
        if i == bytes.count { return true }
        guard bytes[i] == UInt8(ascii: "=") else { return false }
        // VALUE: no C0 control and no DEL, exactly helper.ts MARKER_SPEC_RE (the name part is ASCII, so byte and
        // scalar offsets agree).
        for scalar in spec.unicodeScalars.dropFirst(i + 1) where scalar.value < 0x20 || scalar.value == 0x7F {
            return false
        }
        return true
    }
}

/// Makes caller-supplied strings safe to show in the consent panel: control
/// characters become visible, and bidi overrides / invisible format
/// characters (which could make a command read differently from what it is)
/// are replaced with U+FFFD. Long strings are cut with an ellipsis.
enum DisplayText {
    static func sanitize(_ s: String, maxCharacters: Int) -> String {
        var out = String.UnicodeScalarView()
        for scalar in s.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .control:
                switch scalar {
                case "\n", "\r": out.append("\u{21B5}") // ↵
                case "\t": out.append(" ")
                default: out.append("\u{FFFD}")
                }
            case .format, .lineSeparator, .paragraphSeparator, .privateUse, .unassigned, .surrogate:
                out.append("\u{FFFD}")
            default:
                out.append(scalar)
            }
        }
        let clean = String(out)
        guard clean.count > maxCharacters else { return clean }
        return String(clean.prefix(max(0, maxCharacters - 1))) + "\u{2026}"
    }
}

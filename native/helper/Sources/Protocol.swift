import Foundation

/// Wire protocol of `load-secrets-helper`, protocol 2: ARCHITECTURE §12 (v1 basics in docs/m2-design.md §3). One JSON
/// object in on stdin, one JSON line out on stdout (`watch` streams several), exit 0 whenever a line was written.
/// The TypeScript side is src/native/helper.ts; test/fixtures/fake-helper.mjs speaks the same wire format.
enum HelperInfo {
    static let version = "0.4.0"
    static let protocolVersion = 2
}

/// Every JSON field name the helper writes, in one place.
enum Key {
    static let type = "type"
    static let version = "version"
    static let protocolVersion = "protocol"
    static let se = "se"
    static let biometry = "biometry"
    static let gui = "gui"
    static let keyBlob = "key_blob"
    static let publicKey = "public_key"
    static let sharedSecret = "shared_secret"
    static let choice = "choice"
    static let decision = "decision"
    static let why = "why"
    static let code = "code"
    static let errno = "errno"
    static let message = "message"
    static let event = "event"
    static let id = "id"
    static let ok = "ok"
    // decisions (types.ts PanelDecision)
    static let kind = "kind"
    static let names = "names"
    static let duration = "duration"
    static let minutes = "minutes"
    // peer
    static let peer = "peer"
    static let chain = "chain"
    static let complete = "complete"
    static let reason = "reason"
    // debug subcommands only
    static let value = "value"
    static let types = "types"
    static let changeCount = "change_count"
    static let out = "out"
    static let width = "width"
    static let height = "height"
    static let onConsole = "on_console"
    static let screenLocked = "screen_locked"
    static let result = "result"
    static let enabled = "enabled"
}

/// `type` values of responses.
enum ResponseType {
    static let version = "version"
    static let available = "available"
    static let seKey = "se_key"
    static let shared = "shared"
    static let denied = "denied"
    static let error = "error"
    static let ready = "ready"
    static let event = "event"
    static let ok = "ok"
    static let peer = "peer"
    static let launcher = "launcher"
    static let pasteboard = "pasteboard"
    static let snapshot = "snapshot"
    static let session = "session"
    static let classified = "classified"
    static let decision = "decision"
}

/// `why` of a `denied` response.
enum DenialReason: String {
    case user        // Deny button, Escape, or the panel's close button
    case cancelled   // the sheet was cancelled by the user or by this process (timeout, SIGTERM from the agent)
    case timeout     // nothing decided within timeout_s
}

/// `code` of an `error` response. Stable strings: the agent may switch on them (helper.ts HELPER_ERROR_CODES).
enum ErrorCode: String {
    case usage = "usage"                          // no subcommand, or extra arguments
    case unknownSubcommand = "unknown_subcommand"
    case badRequest = "bad_request"               // not JSON / not an object / missing or mistyped field / out of range
    case requestTooLarge = "request_too_large"
    case badBase64 = "bad_base64"                 // not canonical, padded, standard-alphabet base64
    case badLength = "bad_length"                 // decoded byte length is wrong
    case badPublicKey = "bad_public_key"          // 65 bytes but not a P-256 point
    case badPrivateKey = "bad_private_key"        // 32 bytes but not a valid P-256 scalar
    case badKeyBlob = "bad_key_blob"              // the Secure Enclave rejected key_blob (other Mac, corrupted)
    case badUTF8 = "bad_utf8"                     // copy: value is not UTF-8 text
    case seUnavailable = "se_unavailable"         // no Secure Enclave on this Mac
    case noGUI = "no_gui"                         // no console WindowServer session, or its screen is locked
    case accessControl = "access_control"         // SecAccessControlCreateWithFlags failed
    case seCreateFailed = "se_create_failed"
    case authFailed = "auth_failed"               // LocalAuthentication failed for a reason other than cancel
    case agreementFailed = "agreement_failed"     // key agreement failed for a non-authentication reason
    case pasteboardFailed = "pasteboard_failed"
    case snapshotFailed = "snapshot_failed"
    case internalError = "internal"
    case untrustedLauncher = "untrusted_launcher" // se-agree not started by the load-secrets agent of this install
    case peerUnavailable = "peer_unavailable"     // peer: fd 3 missing / not a connected AF_UNIX socket / struct size
}

struct HelperError: Error {
    let code: ErrorCode
    let message: String
    /// `peer_unavailable` carries the errno of the failed call (0: none, e.g. a struct size mismatch).
    let errno: Int32?

    init(_ code: ErrorCode, _ message: String, errno: Int32? = nil) {
        self.code = code
        self.message = message
        self.errno = errno
    }
}

/// Builders for every response shape. Field order: `type` first.
enum Response {
    static func version() -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.version)),
            (Key.version, .string(HelperInfo.version)),
            (Key.protocolVersion, .int(HelperInfo.protocolVersion)),
        ])
    }

    static func available(se: Bool, biometry: String, gui: Bool) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.available)),
            (Key.se, .bool(se)),
            (Key.biometry, .string(biometry)),
            (Key.gui, .bool(gui)),
        ])
    }

    static func seKey(blob: Data, publicKey: Data) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.seKey)),
            (Key.keyBlob, .string(blob.base64EncodedString())),
            (Key.publicKey, .string(publicKey.base64EncodedString())),
        ])
    }

    /// `se-agree` approved: the shared secret and what the user chose in the panel (types.ts PanelDecision).
    static func shared(secret: Data, decision: JSONValue) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.shared)),
            (Key.sharedSecret, .string(secret.base64EncodedString())),
            (Key.decision, decision),
        ])
    }

    /// `test-agree` (unchanged from protocol 1): no panel, so the v1 `choice: "once"`.
    static func testShared(secret: Data) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.shared)),
            (Key.sharedSecret, .string(secret.base64EncodedString())),
            (Key.choice, .string("once")),
        ])
    }

    static func denied(_ why: DenialReason) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.denied)),
            (Key.why, .string(why.rawValue)),
        ])
    }

    /// `{type, code, message}`, or `{type, code, errno, message}` when the error carries an errno.
    static func error(_ e: HelperError) -> JSONValue {
        var fields: [(String, JSONValue)] = [
            (Key.type, .string(ResponseType.error)),
            (Key.code, .string(e.code.rawValue)),
        ]
        if let n = e.errno { fields.append((Key.errno, .int(Int(n)))) }
        fields.append((Key.message, .string(e.message)))
        return .object(fields)
    }

    static func ready() -> JSONValue {
        .object([(Key.type, .string(ResponseType.ready))])
    }

    static func event(_ name: String) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.event)),
            (Key.event, .string(name)),
        ])
    }

    /// `watch`: a watched process exited (`exit`), or was already gone / the pid names another process (`gone`).
    static func procExit(id: String, why: String) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.event)),
            (Key.event, .string("proc_exit")),
            (Key.id, .string(id)),
            (Key.why, .string(why)),
        ])
    }

    /// `launcher-check`: the se-agree launcher check, without a request, a key or UI.
    static func launcher(ok: Bool, why: String?) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.launcher)),
            (Key.ok, .bool(ok)),
            (Key.why, why.map { .string($0) } ?? .null),
        ])
    }

    static func ok() -> JSONValue {
        .object([(Key.type, .string(ResponseType.ok))])
    }

    static func pasteboard(value: Data?, types: [String], changeCount: Int) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.pasteboard)),
            (Key.value, value.map { .string($0.base64EncodedString()) } ?? .null),
            (Key.types, .array(types.map { .string($0) })),
            (Key.changeCount, .int(changeCount)),
        ])
    }

    static func snapshot(out: String, width: Int, height: Int) -> JSONValue {
        .object([
            (Key.type, .string(ResponseType.snapshot)),
            (Key.out, .string(out)),
            (Key.width, .int(width)),
            (Key.height, .int(height)),
        ])
    }
}

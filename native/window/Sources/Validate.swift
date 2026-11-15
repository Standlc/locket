import Foundation

/// Validation of what the page sends (ARCHITECTURE §15.2): every BridgeCall is checked for shape, types and lengths,
/// and a `request` body is rebuilt field by field from an allow-list per WindowRequestType, so anything else the page
/// put in it (`v`, `caller`, `auth`, `grant`, `value`, `token`, unknown keys) is dropped. The window names every project
/// by id and every entry write by environment: nothing the page sends resolves from a cwd or a default.
enum Validate {
    struct Refusal: Error { let message: String }

    /// src/protocol.ts WindowRequestType.
    static let windowTypes: Set<String> = [
        "status", "list", "describe_dir", "grants_list", "grant_revoke", "lock",
        "project_add", "project_rename", "project_remove",
        "env_add", "env_update", "env_rename", "env_remove", "env_default",
        "update_entry", "remove", "rename", "copy_value",
    ]
    /// Window request types that never authorize: no activation yield, no overlay, the short timeout.
    static let neverApproval: Set<String> = ["status", "list", "describe_dir", "grants_list", "grant_revoke", "lock"]

    static let maxName = 256
    static let maxPath = 4096
    static let maxNotes = 16 * 1024

    static func refuse(_ m: String) -> Refusal { Refusal(message: m) }

    static func str(_ o: [String: Any], _ k: String, max: Int = maxName, absolute: Bool = false) throws -> String {
        guard let s = J.string(o[k], max: max), !s.isEmpty, !s.contains("\u{0}") else { throw refuse("\(k) must be a non-empty string of at most \(max) characters") }
        if absolute && !s.hasPrefix("/") { throw refuse("\(k) must be an absolute path") }
        return s
    }

    static func optBool(_ o: [String: Any], _ k: String, into out: inout [String: Any]) throws {
        guard let v = o[k], !(v is NSNull) else { return }
        guard let b = J.bool(v) else { throw refuse("\(k) must be a boolean") }
        out[k] = b
    }

    /// `{id}` only: the window never names a project by name or leaves it to resolution.
    static func projectId(_ v: Any?, field: String = "project") throws -> [String: Any] {
        guard let o = v as? [String: Any], o.count == 1, let id = WindowState.validId(o["id"]) else {
            throw refuse("\(field) must be {id}")
        }
        return ["id": id]
    }

    static func rule(_ v: Any?) throws -> [String: Any] {
        guard let o = v as? [String: Any], o["kind"] as? String == "repo" else { throw refuse("a project must be associated with a repository") }
        return ["kind": "repo", "identity": try str(o, "identity", max: maxPath)]
    }

    static func rules(_ v: Any?) throws -> [[String: Any]] {
        guard let a = v as? [Any], a.count == 1 else { throw refuse("a project must be associated with exactly one repository") }
        return try a.map(rule)
    }

    static func kind(_ v: Any?) throws -> String {
        guard let s = v as? String, s == "value" else { throw refuse("kind must be value") }
        return s
    }

    /// The rebuilt WindowRequestBody (without `v` and `caller`, which the link adds).
    static func requestBody(_ any: Any?) throws -> [String: Any] {
        guard let b = any as? [String: Any], let type = b["type"] as? String else { throw refuse("request needs a body with a type") }
        guard windowTypes.contains(type) else { throw refuse("request type \(type) is not available to the window") }
        var out: [String: Any] = ["type": type]
        switch type {
        case "status":
            try optBool(b, "whoami", into: &out)
        case "list", "grants_list", "lock":
            break
        case "describe_dir":
            out["dir"] = try str(b, "dir", max: maxPath, absolute: true)
        case "grant_revoke":
            if b["id"] as? String == "all" { out["id"] = "all" }
            else if let id = WindowState.validId(b["id"]) { out["id"] = id }
            else { throw refuse("id must be a grant or token id, or all") }
        case "project_add":
            out["name"] = try str(b, "name")
            out["scopes"] = try rules(b["scopes"])
        case "project_rename":
            out["project"] = try projectId(b["project"])
            out["to"] = try str(b, "to")
        case "project_remove":
            out["project"] = try projectId(b["project"])
            try optBool(b, "deleteEntries", into: &out)
        case "env_add":
            out["name"] = try str(b, "name")
            if let ia = b["inject_as"], !(ia is NSNull) { out["inject_as"] = try str(b, "inject_as") }
            if let c = b["create"], !(c is NSNull) {
                guard b["project"] == nil || b["project"] is NSNull else { throw refuse("env_add names a project or creates one, not both") }
                guard let co = c as? [String: Any], let p = co["project"] as? [String: Any] else { throw refuse("create must be {project: {name, scopes}}") }
                out["create"] = ["project": ["name": try str(p, "name"), "scopes": try rules(p["scopes"])]]
            } else {
                out["project"] = try projectId(b["project"])
            }
        case "env_update":
            out["project"] = try projectId(b["project"])
            out["name"] = try str(b, "name")
            if b["inject_as"] is NSNull { out["inject_as"] = NSNull() } else { out["inject_as"] = try str(b, "inject_as") }
        case "env_rename":
            out["project"] = try projectId(b["project"])
            out["from"] = try str(b, "from")
            out["to"] = try str(b, "to")
        case "env_remove":
            out["project"] = try projectId(b["project"])
            out["name"] = try str(b, "name")
            try optBool(b, "deleteEntries", into: &out)
        case "env_default":
            out["project"] = try projectId(b["project"])
            if b["env"] is NSNull { out["env"] = NSNull() } else { out["env"] = try str(b, "env") }
        case "update_entry":
            out["project"] = try projectId(b["project"])
            out["env"] = try str(b, "env")
            out["name"] = try str(b, "name")
            if b["toName"] != nil { out["toName"] = try str(b, "toName") }
            if b["toEnv"] != nil { out["toEnv"] = try str(b, "toEnv") }
            if let k = b["kind"], !(k is NSNull) { out["kind"] = try kind(k) }
            if let n = b["notes"] {
                if n is NSNull { out["notes"] = NSNull() } else { out["notes"] = try str(b, "notes", max: maxNotes) }
            }
        case "remove":
            out["project"] = try projectId(b["project"])
            out["env"] = try str(b, "env")
            out["name"] = try str(b, "name")
        case "rename":
            out["project"] = try projectId(b["project"])
            out["env"] = try str(b, "env")
            out["from"] = try str(b, "from")
            out["to"] = try str(b, "to")
        case "copy_value":
            out["project"] = try projectId(b["project"])
            out["name"] = try str(b, "name")
            out["from"] = try str(b, "from")
            out["to"] = try str(b, "to")
            if let tp = b["toProject"], !(tp is NSNull) { out["toProject"] = try projectId(tp, field: "toProject") }
            try optBool(b, "replace", into: &out)
        default:
            throw refuse("request type \(type) is not available to the window")
        }
        return out
    }

    /// BridgeRect in CSS pixels.
    static func rect(_ v: Any?) -> NSRect? {
        guard let o = v as? [String: Any], let x = J.number(o["x"]), let y = J.number(o["y"]),
              let w = J.number(o["width"]), let h = J.number(o["height"]), w >= 0, h >= 0,
              abs(x) < 1e6, abs(y) < 1e6, w < 1e6, h < 1e6 else { return nil }
        return NSRect(x: x, y: y, width: w, height: h)
    }
}

/// The response filter (ARCHITECTURE §15.2): only WindowResponse types reach the page; any other type, or any response
/// with a `value`, `values`, `entries`, `token` or `passphrase` key, is dropped and logged by type only, and the page
/// gets `internal`. As defence in depth the host also drops a response carrying a `value`, `values`, `token` or
/// `passphrase` key at any depth (no allowed response has one; `entries` legitimately appears inside a project).
/// `needs_unlock` never reaches the page: the approval loop consumes it.
enum PageFilter {
    static let allowedTypes: Set<String> = ["ok", "project", "list", "dir", "status", "grants", "revoked", "setup", "copied"]
    static let forbiddenTopKeys: Set<String> = ["value", "values", "entries", "token", "passphrase"]
    static let forbiddenDeepKeys: Set<String> = ["value", "values", "token", "passphrase"]
    static let errorCodes: Set<String> = [
        "no_vault", "vault_exists", "needs_migration", "bad_passphrase", "tampered", "no_project", "no_env", "unknown_env",
        "ambiguous", "not_found", "exists", "missing", "invalid_name", "invalid_scope", "nested_env_mismatch", "cancelled",
        "denied", "no_auth_method", "no_gui", "token_invalid", "token_mismatch", "agent_unavailable", "io",
        "invalid_request", "internal",
    ]

    enum Outcome {
        case page([String: Any])
        case error(code: String, message: String, hints: [String])
        case needsUnlock([String: Any])
        case dropped(type: String)
    }

    static func hasDeepKey(_ v: Any, depth: Int = 0) -> Bool {
        if depth > 40 { return true }
        if let d = v as? [String: Any] {
            for (k, x) in d {
                if forbiddenDeepKeys.contains(k) || hasDeepKey(x, depth: depth + 1) { return true }
            }
        } else if let a = v as? [Any] {
            for x in a where hasDeepKey(x, depth: depth + 1) { return true }
        }
        return false
    }

    static func classify(_ res: [String: Any]) -> Outcome {
        let type = res["type"] as? String ?? "?"
        if type == "error" {
            let code = (res["code"] as? String).flatMap { errorCodes.contains($0) ? $0 : nil } ?? "internal"
            var message = res["message"] as? String ?? code
            if message.count > 2000 { message = String(message.prefix(2000)) + "…" }
            let hints = ((res["hints"] as? [Any]) ?? []).prefix(16).compactMap { J.string($0, max: 4096) }
            return .error(code: code, message: message, hints: Array(hints))
        }
        if type == "needs_unlock" { return .needsUnlock(res) }
        guard allowedTypes.contains(type), res.keys.allSatisfy({ !forbiddenTopKeys.contains($0) }), !hasDeepKey(res) else {
            return .dropped(type: type)
        }
        return .page(res)
    }
}

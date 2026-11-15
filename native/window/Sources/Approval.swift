import AppKit

/// The approval loop (ARCHITECTURE §15.2) for every request that can need approval: right before sending, yield
/// activation to the helper so its panel can take key focus; tell the page `approval: waiting` (its blocking overlay)
/// and swallow clicks in the web view; one such request at a time, the CLI's 120 s deadline. On `needs_unlock` (no
/// Touch ID path) the native passphrase sheet asks (with the grant pop-up when `canGrant`), three attempts, and the
/// request is sent again with `auth`, `grant` and the pins of §13. When the reply arrives and the window is not active,
/// it activates itself. The window never approves anything itself.
@MainActor
final class Approval {
    enum Outcome {
        case response([String: Any])
        case cancelled
        case failure(AgentLink.Failure)
    }

    static let attempts = 3
    /// src/cli/unlock.ts PROJECT_REF_OPS / ENV_OPS: the fields pinned on the retry.
    static let projectRefOps: Set<String> = [
        "run", "get", "export", "set", "update_entry", "remove", "rename", "copy_value", "import",
        "project_rename", "project_remove",
        "env_add", "env_update", "env_remove", "env_rename", "env_default",
    ]
    static let envOps: Set<String> = ["run", "get", "export", "set", "update_entry", "remove", "rename", "import"]

    let link: AgentLink
    let presenter: Presenter
    let shield: ClickShield
    /// Live: really yield and activate. Tests: log only (nothing takes focus).
    let live: Bool
    var push: (_ event: [String: Any]) -> Void = { _ in }
    private(set) var busy = false
    private(set) var yields = 0
    private(set) var activations = 0
    private(set) var sent: [String] = []

    init(link: AgentLink, presenter: Presenter, shield: ClickShield, live: Bool) {
        self.link = link
        self.presenter = presenter
        self.shield = shield
        self.live = live
    }

    func run(_ request: [String: Any]) async -> Outcome {
        guard !busy else {
            return .failure(AgentLink.Failure(code: "invalid_request", message: "another request is waiting for approval; finish it first", hints: []))
        }
        busy = true
        begin()
        defer {
            end()
            busy = false
        }
        let type = request["type"] as? String ?? "?"
        sent.append(type)
        let first = await link.send(request, timeout: AgentLink.approvalTimeoutSeconds)
        guard case .success(let need) = first else {
            if case .failure(let f) = first { return .failure(f) }
            return .cancelled
        }
        guard need["type"] as? String == "needs_unlock" else { return Self.outcome(need) }

        var wrong = false
        for attempt in 1...Self.attempts {
            let ask = Self.ask(need, request: request, attemptsLeft: Self.attempts - attempt + 1, wrong: wrong)
            guard let answer = await presenter.askPassphrase(ask) else { return .cancelled }
            var retry = Self.retry(request, need: need, passphrase: answer.passphrase, grant: answer.grantJSON)
            let r = await link.send(retry, timeout: AgentLink.approvalTimeoutSeconds)
            retry.removeAll()
            switch r {
            case .failure(let f):
                return .failure(f)
            case .success(let res):
                let t = res["type"] as? String
                if t == "error", res["code"] as? String == "bad_passphrase", attempt < Self.attempts {
                    wrong = true
                    continue
                }
                if t == "needs_unlock" {
                    return .failure(AgentLink.Failure(code: "internal", message: "the agent asked for approval again", hints: []))
                }
                return Self.outcome(res)
            }
        }
        return .cancelled
    }

    /// User cancellation is a quiet outcome; other denials and authentication failures remain errors.
    private static func outcome(_ response: [String: Any]) -> Outcome {
        if response["type"] as? String == "error", response["code"] as? String == "denied",
           J.bool(response["cancelled"]) == true { return .cancelled }
        return .response(response)
    }

    private func begin() {
        if live {
            if #available(macOS 14.0, *) { NSApp.yieldActivation(toApplicationWithBundleIdentifier: HostInfo.helperBundleId) }
        }
        yields += 1
        Log.event("yield_activation", ["to": HostInfo.helperBundleId, "called": live])
        shield.active = true
        push(["event": "approval", "state": "waiting"])
    }

    private func end() {
        shield.active = false
        push(["event": "approval", "state": "done"])
        if live && !NSApp.isActive {
            activations += 1
            if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
        }
    }

    /// §13 step 5: the original request with auth, grant (only when canGrant and not once) and the pins.
    static func retry(_ request: [String: Any], need: [String: Any], passphrase: String, grant: [String: Any]?) -> [String: Any] {
        var out = request
        let type = request["type"] as? String ?? ""
        out["auth"] = ["passphrase": passphrase]
        out.removeValue(forKey: "grant")
        if J.bool(need["canGrant"]) == true, let grant { out["grant"] = grant }
        if let p = need["project"] as? [String: Any], let id = p["id"] as? String, projectRefOps.contains(type) {
            out["project"] = ["id": id]
            if var create = out["create"] as? [String: Any], create["project"] != nil {
                create.removeValue(forKey: "project")
                if create.isEmpty { out.removeValue(forKey: "create") } else { out["create"] = create }
            }
        }
        if let env = need["env"] as? String, envOps.contains(type) { out["env"] = env }
        return out
    }

    static let adminWords: [String: String] = [
        "window_session": "Unlock Load Secrets",
        "project_add": "Create project", "project_rename": "Rename project", "project_remove": "Remove project",
        "env_add": "Add an environment to",
        "env_update": "Change an environment of", "env_rename": "Rename an environment of",
        "env_remove": "Remove an environment from", "env_default": "Set the default environment of",
        "copy_value": "Copy a value in", "settings_update": "Change the settings", "migrate": "Migrate the vault",
    ]

    /// The sheet's header, from the needs_unlock fields (as the terminal header of §13 step 3).
    static func ask(_ need: [String: Any], request: [String: Any], attemptsLeft: Int, wrong: Bool) -> PassphraseAsk {
        let op = need["op"] as? String ?? (request["type"] as? String ?? "")
        let reason = need["reason"] as? String ?? "admin"
        let projectObj = need["project"] as? [String: Any]
        let project = projectObj?["name"] as? String
        let env = need["env"] as? String
        let names = (need["names"] as? [Any])?.compactMap { $0 as? String } ?? []
        let place = project.map { p in env.map { "\(p) [\($0)]" } ?? p } ?? ""
        let title: String
        switch reason {
        case "reveal":
            if op == "get" {
                title = "\(request["purpose"] as? String == "copy" ? "Copy" : "Reveal") \(names.first ?? "a secret") from \(place)"
            } else {
                title = "Export \(names.count) secret\(names.count == 1 ? "" : "s") from \(place)"
            }
        case "write":
            let shown = names.count > 4 ? names.prefix(4).joined(separator: ", ") + " and \(names.count - 4) more" : names.joined(separator: ", ")
            title = "Change \(shown.isEmpty ? "secrets" : shown) in \(place)"
        case "run":
            title = "Use \(names.count) secret\(names.count == 1 ? "" : "s") from \(place)"
        default:
            let words = adminWords[op] ?? op.replacingOccurrences(of: "_", with: " ")
            title = project.map { "\(words) \($0)" } ?? words
        }
        var lines: [String] = []
        if let d = need["detail"] as? String, !d.isEmpty { lines.append(d) }
        if let a = need["agent"] as? String, !a.isEmpty {
            lines.append("Requested by an AI agent: \(a). This approval covers this request only.")
        } else if J.bool(need["verified"]) == false {
            let why = need["whyUnverified"] as? String ?? "the requesting process could not be verified"
            lines.append("This approval covers this request only: \(why).")
        }
        let canGrant = J.bool(need["canGrant"]) == true
        let kind = need["grantKind"] as? String == "run" ? "runs" : "writes"
        let maxMinutes = min(max(J.int(need["maxMinutes"]) ?? 720, 1), 720)
        return PassphraseAsk(title: title, lines: lines, canGrant: canGrant, grantLabel: "Remember for \(place) (\(kind)):",
                             untilLock: canGrant && J.bool(need["untilLock"]) == true, maxMinutes: maxMinutes,
                             attemptsLeft: attemptsLeft, wrong: wrong)
    }
}

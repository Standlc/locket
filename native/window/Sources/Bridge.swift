import AppKit
import WebKit

/// The page ⇄ native bridge (ARCHITECTURE §15.2).
///
/// UI → native: `window.webkit.messageHandlers.secrets.postMessage(call)` resolves with a BridgeReply
/// (WKScriptMessageHandlerWithReply, page content world, main frame of lsw://app only). Every call is validated; a
/// `request` body is rebuilt from an allow-list (Validate), so `v`, `caller`, `auth` and `grant` are always the host's.
/// native → UI: `window.__secretsBridge.receive(event)` through callAsyncJavaScript with the event as an argument, into
/// the queue the document-start user script installs. Neither path is subject to the page's CSP.
///
/// Typed/imported values are sent only on Save. Stored values enter the edit form only through reveal_edit_value
/// after fresh native approval; ordinary reveal uses a native popover, copy is written by the agent, and generic
/// responses pass PageFilter. Passphrases and tokens stay native; value text is never recorded in diagnostics.
@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "secrets"
    static let revealSeconds = 30

    /// Installed at document start in the page world, main frame only.
    static func bootstrap(_ documentId: String) -> String { """
    (() => {
      const queue = [];
      let sink = null;
      const deliver = (fn, e) => { try { fn(e); } catch (x) { /* the page's own error */ } };
      const api = Object.freeze({
        documentId: '\(documentId)',
        receive(event) { if (sink) deliver(sink, event); else if (queue.length < 256) queue.push(event); return true; },
        subscribe(fn) {
          if (typeof fn !== 'function') return () => {};
          sink = fn;
          while (queue.length) deliver(fn, queue.shift());
          return () => { if (sink === fn) sink = null; };
        },
      });
      Object.defineProperty(window, '__secretsBridge', { value: api, writable: false, configurable: false, enumerable: false });
    })();
    """ }

    let link: AgentLink
    let development: DevelopmentOrigin?
    /// Set once the window exists (the live presenter needs it).
    var presenter: Presenter!
    var approval: Approval!
    weak var webView: WKWebView?
    /// The selection `ready` returns (the host resolves `last` to the remembered project).
    var selection: () -> [String: Any] = { ["kind": "last"] }
    var remember: (String?) -> Void = { _ in }
    var onLock: () -> Void = {}
    var onAuthenticate: () -> Void = {}
    private var sessionAvailable = false
    private var savingValue = false
    private var choosingImportFile = false
    private var sessionLockEpoch = 0
    private var sessionLatched = false
    private var endingSession: Task<Void, Never>?
    private(set) var pageReady = false
    private(set) var documentId = UUID().uuidString.lowercased()

    // Evidence for the tests (types and codes only; every reply and push is also scanned there for secrets).
    private(set) var refusals: [String] = []
    private(set) var dropped: [String] = []
    var recordReplies = false
    /// Tests substitute a private pasteboard so copying names never changes the user's clipboard.
    var namePasteboard: NSPasteboard = .general
    private(set) var replies: [String] = []
    private(set) var pushes: [String] = []

    init(link: AgentLink, development: DevelopmentOrigin? = nil) {
        self.link = link
        self.development = development
    }

    func pageReloading() { pageReady = false; documentId = UUID().uuidString.lowercased() }

    // MARK: replies

    static func okReply(_ extra: [String: Any] = [:]) -> [String: Any] {
        var o = extra
        o["ok"] = true
        return o
    }

    static func errorReply(_ code: String, _ message: String, _ hints: [String] = []) -> [String: Any] {
        ["ok": false, "error": ["code": code, "message": message, "hints": hints]]
    }

    static let cancelledReply: [String: Any] = ["ok": false, "cancelled": true]

    private func send(_ reply: [String: Any], _ handler: @MainActor @Sendable (Any?, String?) -> Void) {
        if recordReplies {
            // Explicit file previews and approved edit reveals must not retain their text in diagnostics.
            var recorded = reply
            if recorded["importFile"] != nil { recorded["importFile"] = ["redacted": true] }
            if recorded["editValue"] != nil { recorded["editValue"] = "[redacted]" }
            replies.append(Log.json(recorded))
        }
        handler(reply, nil)
    }

    private func refuse(_ handler: @MainActor @Sendable (Any?, String?) -> Void, _ message: String) {
        refusals.append(message)
        Log.event("bridge_refused", ["why": message])
        send(Self.errorReply("invalid_request", message), handler)
    }

    /// What the page gets for an agent answer: allowed responses, errors with their code, message and hints; anything
    /// else is dropped and logged by type only.
    func pageReply(_ r: Result<[String: Any], AgentLink.Failure>, extra: [String: Any] = [:]) -> [String: Any] {
        switch r {
        case .failure(let f):
            return Self.errorReply(f.code, f.message, f.hints)
        case .success(let res):
            switch PageFilter.classify(res) {
            case .page(let ok):
                var o = extra
                o["response"] = ok
                return Self.okReply(o)
            case .error(let code, let message, let hints):
                return Self.errorReply(code, message, hints)
            case .needsUnlock:
                dropped.append("needs_unlock")
                Log.event("response_dropped", ["type": "needs_unlock"])
                return Self.errorReply("internal", "the agent asked for an approval the window cannot show")
            case .dropped(let type):
                dropped.append(type)
                Log.event("response_dropped", ["type": type])
                return Self.errorReply("internal", "the window refused a response it must not show (\(type))")
            }
        }
    }

    func outcomeReply(_ o: Approval.Outcome, extra: [String: Any] = [:]) -> [String: Any] {
        switch o {
        case .cancelled: return Self.cancelledReply
        case .failure(let f): return Self.errorReply(f.code, f.message, f.hints)
        case .response(let res): return pageReply(.success(res), extra: extra)
        }
    }

    // MARK: UI → native

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        let trustedOrigin = development.map { $0.contains(origin) }
            ?? (origin.protocol == AppSchemeHandler.scheme && origin.host == AppSchemeHandler.host && origin.port == 0)
        guard message.frameInfo.isMainFrame, trustedOrigin, message.world == WKContentWorld.page
        else { return refuse(replyHandler, "only the window's own page may call the host") }
        guard let body = message.body as? [String: Any], let call = body["call"] as? String else {
            return refuse(replyHandler, "a bridge call is {call, …}")
        }
        switch call {
        case "ready":
            guard body["documentId"] as? String == documentId else { return refuse(replyHandler, "the page is no longer current") }
            pageReady = true
            send(Self.okReply(["selection": selection()]), replyHandler)
        case "window_session":
            guard let action = body["action"] as? String, ["status", "unlock"].contains(action) else {
                return refuse(replyHandler, "window_session action must be status or unlock")
            }
            Task { @MainActor in self.send(await self.windowSession(action), replyHandler) }
        case "request":
            let clean: [String: Any]
            do { clean = try Validate.requestBody(body["body"]) } catch let e as Validate.Refusal {
                return refuse(replyHandler, e.message)
            } catch { return refuse(replyHandler, "invalid request") }
            Task { @MainActor in self.send(await self.request(clean), replyHandler) }
        case "reveal", "copy":
            guard let projectId = WindowState.validId(body["projectId"]),
                  let env = J.string(body["env"], max: Validate.maxName), !env.isEmpty,
                  let name = J.string(body["name"], max: Validate.maxName), !name.isEmpty
            else { return refuse(replyHandler, "\(call) needs projectId, env and name") }
            if call == "reveal" {
                let anchor = Validate.rect(body["anchor"])
                guard body["anchor"] == nil || anchor != nil else { return refuse(replyHandler, "anchor must be {x, y, width, height}") }
                Task { @MainActor in self.send(await self.reveal(projectId, env, name, anchor), replyHandler) }
            } else {
                Task { @MainActor in self.send(await self.copy(projectId, env, name), replyHandler) }
            }
        case "copy_name":
            guard pageReady, body["documentId"] as? String == documentId else {
                return refuse(replyHandler, "the page is no longer current")
            }
            guard let name = J.string(body["name"], max: Validate.maxName),
                  name.range(of: "\\A[A-Za-z_][A-Za-z0-9_]*\\z", options: .regularExpression) != nil
            else { return refuse(replyHandler, "copy_name needs a valid secret name") }
            namePasteboard.clearContents()
            send(namePasteboard.setString(name, forType: .string) ? Self.okReply()
                 : Self.errorReply("internal", "The name could not be copied."), replyHandler)
        case "reveal_edit_value":
            guard pageReady, body["documentId"] as? String == documentId else {
                return refuse(replyHandler, "the page is no longer current")
            }
            guard let projectId = WindowState.validId(body["projectId"]),
                  let env = try? Validate.str(body, "env"), let name = try? Validate.str(body, "name") else {
                return refuse(replyHandler, "reveal_edit_value needs projectId, env and name")
            }
            let requestedDocument = documentId
            let requestedEpoch = sessionLockEpoch
            Task { @MainActor in
                self.send(await self.revealEditValue(projectId, env, name, document: requestedDocument, epoch: requestedEpoch), replyHandler)
            }
        case "edit_entry":
            guard pageReady, body["documentId"] as? String == documentId else {
                return refuse(replyHandler, "the page is no longer current")
            }
            let parsed: EditEntryCall
            do { parsed = try EditEntryCall(body) } catch let e as Validate.Refusal {
                return refuse(replyHandler, e.message)
            } catch { return refuse(replyHandler, "invalid edit_entry") }
            let requestedDocument = documentId
            Task { @MainActor in
                guard self.pageReady, self.documentId == requestedDocument else {
                    parsed.clearValue()
                    return self.refuse(replyHandler, "the page is no longer current")
                }
                self.send(await self.editEntry(parsed), replyHandler)
            }
        case "set_value":
            guard pageReady, body["documentId"] as? String == documentId else {
                return refuse(replyHandler, "the page is no longer current")
            }
            let parsed: SetValueCall
            do { parsed = try SetValueCall(body) } catch let e as Validate.Refusal {
                return refuse(replyHandler, e.message)
            } catch { return refuse(replyHandler, "invalid set_value") }
            let requestedDocument = documentId
            Task { @MainActor in
                guard self.pageReady, self.documentId == requestedDocument else {
                    parsed.clearValue()
                    return self.refuse(replyHandler, "the page is no longer current")
                }
                self.send(await self.setValue(parsed), replyHandler)
            }
        case "choose_import_file":
            guard pageReady, body["documentId"] as? String == documentId else {
                return refuse(replyHandler, "the page is no longer current")
            }
            guard let projectId = WindowState.validId(body["projectId"]) else { return refuse(replyHandler, "choose_import_file needs a projectId") }
            let requestedDocument = documentId
            let requestedEpoch = sessionLockEpoch
            Task { @MainActor in
                self.send(await self.chooseImportFile(projectId, document: requestedDocument, epoch: requestedEpoch), replyHandler)
            }
        case "import_values":
            guard pageReady, body["documentId"] as? String == documentId else {
                return refuse(replyHandler, "the page is no longer current")
            }
            let parsed: ImportValuesCall
            do { parsed = try ImportValuesCall(body) } catch let e as Validate.Refusal {
                return refuse(replyHandler, e.message)
            } catch { return refuse(replyHandler, "invalid import_values") }
            let requestedDocument = documentId
            let requestedEpoch = sessionLockEpoch
            Task { @MainActor in
                guard self.pageReady, self.documentId == requestedDocument, self.sessionLockEpoch == requestedEpoch else {
                    parsed.clearValues()
                    return self.refuse(replyHandler, "the page is no longer current")
                }
                self.send(await self.importValues(parsed), replyHandler)
            }
        case "choose_folder":
            Task { @MainActor in self.send(await self.chooseFolder(), replyHandler) }
        case "setup":
            Task { @MainActor in self.send(await self.setup(), replyHandler) }
        case "remember_selection":
            let raw = body["projectId"]
            if raw == nil || raw is NSNull {
                remember(nil)
            } else {
                guard let id = WindowState.validId(raw) else { return refuse(replyHandler, "projectId must be an id or null") }
                remember(id)
            }
            send(Self.okReply(), replyHandler)
        default:
            refuse(replyHandler, "unknown bridge call")
        }
    }

    // MARK: calls

    /// Session state is metadata only. Rebuild its exact shape instead of allowing a new generic agent response
    /// through PageFilter; a misbehaving agent must never smuggle values or credentials into the page here.
    static func sessionMetadata(_ response: [String: Any]) -> [String: Any]? {
        let allowed: Set<String> = ["type", "unlocked", "available", "expiresAt", "reason"]
        guard Set(response.keys).isSubset(of: allowed), response["type"] as? String == "window_session",
              let unlocked = J.bool(response["unlocked"]), let available = J.bool(response["available"]),
              response["expiresAt"] is NSNull || (J.int(response["expiresAt"]).map { $0 >= 0 } ?? false),
              !unlocked || available else { return nil }
        var out: [String: Any] = ["unlocked": unlocked, "available": available, "expiresAt": response["expiresAt"]!]
        if response["reason"] != nil {
            guard let reason = J.string(response["reason"], max: 512) else { return nil }
            out["reason"] = reason
        }
        return out
    }

    func windowSession(_ action: String) async -> [String: Any] {
        let epoch = sessionLockEpoch
        let outcome: Approval.Outcome
        if action == "unlock" {
            await endingSession?.value
            onAuthenticate()
            outcome = await approval.run(["type": "window_session"])
        } else {
            switch await link.send(["type": "window_session_status"], timeout: AgentLink.pollTimeoutSeconds) {
            case .success(let response): outcome = .response(response)
            case .failure(let failure): outcome = .failure(failure)
            }
        }
        guard case .response(let response) = outcome, var session = Self.sessionMetadata(response) else {
            return outcomeReply(outcome)
        }
        sessionAvailable = session["available"] as? Bool ?? false
        if action == "unlock", epoch == sessionLockEpoch, session["unlocked"] as? Bool == true { sessionLatched = false }
        if sessionLatched || epoch != sessionLockEpoch {
            session["unlocked"] = false
            session["expiresAt"] = NSNull()
        }
        // Status replies are consumed by their own poll. An event would invalidate that same poll in the UI.
        if action == "unlock" { push(["event": "window_session", "session": session]) }
        return Self.okReply(["session": session])
    }

    func sessionLocked() {
        sessionLockEpoch += 1
        sessionLatched = true
        push(["event": "window_session", "session": ["unlocked": false, "available": sessionAvailable, "expiresAt": NSNull()]])
    }

    func endWindowSession() {
        sessionLocked()
        let previous = endingSession
        endingSession = Task { @MainActor in
            await previous?.value
            _ = await link.send(["type": "window_session_end"], timeout: AgentLink.pollTimeoutSeconds)
        }
    }

    /// CRUD is authorized by the agent's process-bound app session. It must never open an individual approval or
    /// ask a passphrase after expiry; the explicit Unlock action is the only way to renew editing authorization.
    static let sessionWrites: Set<String> = [
        "set", "update_entry", "remove", "rename", "copy_value", "import", "project_add", "project_rename",
        "project_remove", "env_add", "env_update", "env_remove", "env_rename", "env_default",
    ]

    func write(_ body: [String: Any]) async -> [String: Any] {
        guard !sessionLatched else { return Self.errorReply("denied", "Unlock Load Secrets to edit your vault.") }
        let result = await link.send(body, timeout: AgentLink.approvalTimeoutSeconds)
        if case .success(let response) = result, response["type"] as? String == "error",
           response["code"] as? String == "denied" { sessionLocked() }
        return pageReply(result)
    }

    func request(_ body: [String: Any]) async -> [String: Any] {
        let type = body["type"] as? String ?? ""
        if Self.sessionWrites.contains(type) { return await write(body) }
        if Validate.neverApproval.contains(type) {
            let r = await link.send(body, timeout: AgentLink.pollTimeoutSeconds)
            if type == "lock" { presenter.closeReveal("lock"); sessionLocked(); onLock() }
            return pageReply(r)
        }
        return outcomeReply(await approval.run(body))
    }

    func reveal(_ projectId: String, _ env: String, _ name: String, _ anchor: NSRect?) async -> [String: Any] {
        let o = await approval.run(["type": "get", "project": ["id": projectId], "env": env, "name": name, "purpose": "reveal"])
        guard case .response(let res) = o, res["type"] as? String == "value" else {
            if case .response(let res) = o, res["type"] as? String != "error" {
                // Anything but the value or an error: refused like any response the page must not get.
                return pageReply(.success(res))
            }
            return outcomeReply(o)
        }
        guard let b64 = res["value"] as? String, var value = Data(base64Encoded: b64) else {
            return Self.errorReply("internal", "unreadable value from the agent")
        }
        let shown = (res["name"] as? String) ?? name
        presenter.reveal(name: shown, value: value, anchor: anchor, seconds: Self.revealSeconds) { [weak self] in
            guard let self else { return }
            Task { @MainActor in
                let result = await self.copy(projectId, env, name)
                // Native interaction returns only the same safe copy feedback as the page's own button. Never
                // forward a response payload or the displayed value through this event.
                var reply: [String: Any]
                if J.bool(result["ok"]) == true {
                    reply = Self.okReply(["clearsInSeconds": J.int(result["clearsInSeconds"]) ?? 30])
                } else if J.bool(result["cancelled"]) == true {
                    reply = Self.cancelledReply
                } else if let error = result["error"] as? [String: Any], let code = error["code"] as? String,
                          let message = error["message"] as? String {
                    reply = Self.errorReply(code, message, error["hints"] as? [String] ?? [])
                } else { reply = Self.errorReply("internal", "The copy request could not be completed.") }
                self.push(["event": "copy_result", "name": name, "reply": reply])
            }
        }
        value.zero()
        return Self.okReply()
    }

    func copy(_ projectId: String, _ env: String, _ name: String) async -> [String: Any] {
        let o = await approval.run(["type": "get", "project": ["id": projectId], "env": env, "name": name, "purpose": "copy", "deliver": "clipboard"])
        if case .response(let res) = o, res["type"] as? String == "copied" {
            return pageReply(.success(res), extra: ["clearsInSeconds": J.int(res["clearsInSeconds"]) ?? 0])
        }
        return outcomeReply(o)
    }

    /// The sole stored-value reply to the page: explicit reveal in Edit, after fresh native authentication.
    func revealEditValue(_ projectId: String, _ env: String, _ name: String, document: String, epoch: Int) async -> [String: Any] {
        func current() -> Bool { pageReady && documentId == document && sessionLockEpoch == epoch && !sessionLatched }
        guard current() else { return Self.cancelledReply }
        let outcome = await approval.run(["type": "get", "project": ["id": projectId], "env": env, "name": name, "purpose": "reveal"])
        guard current() else { return Self.cancelledReply }
        guard case .response(let response) = outcome, response["type"] as? String == "value" else { return outcomeReply(outcome) }
        guard let encoded = response["value"] as? String, var data = Data(base64Encoded: encoded) else {
            return Self.errorReply("internal", "Unreadable value from the agent.")
        }
        defer { data.zero() }
        guard data.count <= SetValueCall.maxValueBytes, let text = String(data: data, encoding: .utf8) else {
            return Self.errorReply("invalid_request", "This value cannot be edited as text.")
        }
        return Self.okReply(["editValue": text])
    }

    final class EditEntryCall {
        var request: [String: Any]
        var value: Data?

        init(_ b: [String: Any]) throws {
            guard let id = WindowState.validId(b["projectId"]) else { throw Validate.refuse("edit_entry needs a projectId") }
            request = try Validate.requestBody(b.merging(["type": "update_entry", "project": ["id": id]]) { _, new in new })
            if let raw = b["value"] {
                guard let text = raw as? String else { throw Validate.refuse("value must be text") }
                guard text.utf8.count <= SetValueCall.maxValueBytes else { throw Validate.refuse("The value is larger than 1 MiB.") }
                value = Data(text.utf8)
            }
            guard request["toName"] != nil || request["toEnv"] != nil || value != nil else {
                throw Validate.refuse("No changes to save.")
            }
        }

        func clearValue() { value?.zero(); value = nil }
        deinit { value?.zero() }
    }

    func editEntry(_ c: EditEntryCall) async -> [String: Any] {
        defer { c.clearValue() }
        guard !sessionLatched else { return Self.errorReply("denied", "Unlock Load Secrets to edit your vault.") }
        guard !savingValue, !choosingImportFile, !approval.busy else {
            return Self.errorReply("invalid_request", "Finish the current request before editing a secret.")
        }
        savingValue = true
        defer { savingValue = false }
        var req = c.request
        if let value = c.value { req["value"] = value.base64EncodedString() }
        c.clearValue()
        let reply = await write(req)
        req.removeAll()
        return reply
    }

    final class SetValueCall {
        static let maxValueBytes = 1024 * 1024
        var projectId: String?
        var create: [String: Any]?
        var env: String
        var createEnv: Bool
        var name: String
        var kind: String
        var replace: Bool
        var notes: String?
        var value: Data

        init(_ b: [String: Any]) throws {
            guard let p = b["project"] as? [String: Any], p.count == 1 else { throw Validate.refuse("project must be {id} or {create}") }
            if p["id"] != nil {
                projectId = try Validate.projectId(p)["id"] as? String
            } else if let c = p["create"] as? [String: Any] {
                create = ["name": try Validate.str(c, "name"), "scopes": try Validate.rules(c["scopes"])]
            } else {
                throw Validate.refuse("project must be {id} or {create}")
            }
            env = try Validate.str(b, "env")
            name = try Validate.str(b, "name")
            kind = try Validate.kind(b["kind"])
            guard let r = J.bool(b["replace"]) else { throw Validate.refuse("replace must be a boolean") }
            replace = r
            if let ce = b["createEnv"], !(ce is NSNull) {
                guard let v = J.bool(ce) else { throw Validate.refuse("createEnv must be a boolean") }
                createEnv = v
            } else {
                createEnv = false
            }
            if let n = b["notes"], !(n is NSNull) {
                guard let text = J.string(n, max: Validate.maxNotes), !text.contains("\u{0}") else {
                    throw Validate.refuse("notes must be a string of at most \(Validate.maxNotes) characters")
                }
                notes = text
            }
            if replace && create != nil { throw Validate.refuse("a draft project has no entry to replace") }
            guard let text = b["value"] as? String, !text.isEmpty else {
                throw Validate.refuse("Enter a value.")
            }
            guard text.utf8.count <= Self.maxValueBytes else { throw Validate.refuse("The value is larger than 1 MiB.") }
            value = Data(text.utf8)
        }

        func clearValue() { value.zero(); value.removeAll(keepingCapacity: false) }
        deinit { value.zero() }
    }

    func setValue(_ c: SetValueCall) async -> [String: Any] {
        defer { c.clearValue() }
        guard !sessionLatched else { return Self.errorReply("denied", "Unlock Load Secrets to edit your vault.") }
        guard !savingValue, !choosingImportFile, !approval.busy else {
            return Self.errorReply("invalid_request", "Finish the current request before saving a value.")
        }
        savingValue = true
        defer { savingValue = false }
        var req: [String: Any] = ["type": "set", "env": c.env, "name": c.name, "kind": c.kind, "replace": c.replace,
                                  "value": c.value.base64EncodedString()]
        c.clearValue()
        if let id = c.projectId { req["project"] = ["id": id] }
        var create: [String: Any] = [:]
        if let p = c.create { create["project"] = p }
        if c.createEnv { create["env"] = true }
        if !create.isEmpty { req["create"] = create }
        if let n = c.notes { req["notes"] = n }
        let reply = await write(req)
        req.removeAll()
        return reply
    }

    func chooseFolder() async -> [String: Any] {
        guard let dir = await presenter.chooseFolder() else { return Self.cancelledReply }
        return pageReply(await link.send(["type": "describe_dir", "dir": dir], timeout: AgentLink.pollTimeoutSeconds))
    }

    func chooseImportFile(_ projectId: String, document: String, epoch: Int) async -> [String: Any] {
        func current() -> Bool { pageReady && documentId == document && sessionLockEpoch == epoch && !sessionLatched }
        guard current() else { return Self.cancelledReply }
        guard !choosingImportFile, !savingValue, !approval.busy else {
            return Self.errorReply("invalid_request", "Finish the current request before importing a file.")
        }
        choosingImportFile = true
        defer { choosingImportFile = false }
        let session = await windowSession("status")
        guard current(), J.bool((session["session"] as? [String: Any])?["unlocked"]) == true else {
            return Self.errorReply("denied", "Unlock Load Secrets to import secrets.")
        }
        let result = await link.send(["type": "project_directory", "project": ["id": projectId]], timeout: AgentLink.pollTimeoutSeconds)
        guard current() else { return Self.cancelledReply }
        let directory: String?
        switch result {
        case .failure(let error): return Self.errorReply(error.code, error.message, error.hints)
        case .success(let response):
            if response["type"] as? String == "error" { return pageReply(result) }
            guard Set(response.keys) == ["type", "directory"], response["type"] as? String == "project_directory" else {
                return Self.errorReply("internal", "The repository folder could not be determined.")
            }
            if response["directory"] is NSNull { directory = nil }
            else if let path = J.string(response["directory"], max: Validate.maxPath), path.hasPrefix("/"), !path.contains("\u{0}") { directory = path }
            else { return Self.errorReply("internal", "The repository folder could not be determined.") }
        }
        guard let path = await presenter.chooseImportFile(directory: directory) else { return Self.cancelledReply }
        guard current() else { return Self.cancelledReply }
        let finalSession = await windowSession("status")
        guard current(), J.bool((finalSession["session"] as? [String: Any])?["unlocked"]) == true else { return Self.cancelledReply }
        let homes = [link.paths.home, HomePaths.defaultHome]
        let draft = await Task.detached(priority: .userInitiated) {
            do { return Result<ImportFile.Draft, ImportFile.Failure>.success(try ImportFile.read(path, protectedHomes: homes)) }
            catch let failure as ImportFile.Failure { return .failure(failure) }
            catch { return .failure(ImportFile.Failure(message: "The selected file could not be read.")) }
        }.value
        guard current() else { return Self.cancelledReply }
        switch draft {
        case .success(let file): return Self.okReply(["importFile": ["name": file.name, "text": file.text]])
        case .failure(let error): return Self.errorReply("invalid_request", error.message)
        }
    }

    final class ImportValuesCall {
        let projectId: String
        let env: String
        var entries: [(name: String, value: Data)] = []

        init(_ body: [String: Any]) throws {
            guard let id = WindowState.validId(body["projectId"]) else { throw Validate.refuse("import_values needs a projectId") }
            projectId = id
            env = try Validate.str(body, "env")
            guard env.range(of: "\\A[a-z0-9][a-z0-9_-]{0,31}\\z", options: .regularExpression) != nil, env != "all" else {
                throw Validate.refuse("Choose a valid environment.")
            }
            guard let raw = body["entries"] as? [[String: Any]], !raw.isEmpty, raw.count <= ImportFile.maxEntries else {
                throw Validate.refuse("Import between 1 and 1,000 secrets.")
            }
            var names = Set<String>()
            var total = 0
            for entry in raw {
                guard let name = J.string(entry["name"], max: Validate.maxName),
                      name.range(of: "\\A[A-Za-z_][A-Za-z0-9_]*\\z", options: .regularExpression) != nil,
                      !name.hasPrefix("__LOAD_SECRETS"), names.insert(name).inserted else {
                    throw Validate.refuse("Each imported secret needs a valid, unique name.")
                }
                guard let value = entry["value"] as? String, !value.contains("\u{0}") else { throw Validate.refuse("Imported values must be text without null bytes.") }
                total += value.utf8.count
                guard total <= ImportFile.maxBytes else { throw Validate.refuse("The imported values are larger than 1 MiB in total.") }
                entries.append((name: name, value: Data(value.utf8)))
            }
        }

        func clearValues() {
            for index in entries.indices { entries[index].value.zero() }
            entries.removeAll(keepingCapacity: false)
        }
        deinit { clearValues() }
    }

    func importValues(_ call: ImportValuesCall) async -> [String: Any] {
        defer { call.clearValues() }
        guard !sessionLatched else { return Self.errorReply("denied", "Unlock Load Secrets to import secrets.") }
        guard !savingValue, !choosingImportFile, !approval.busy else {
            return Self.errorReply("invalid_request", "Finish the current request before importing secrets.")
        }
        savingValue = true
        defer { savingValue = false }
        var request: [String: Any] = ["type": "import", "project": ["id": call.projectId], "env": call.env,
            "entries": call.entries.map { ["name": $0.name, "value": $0.value.base64EncodedString()] }]
        call.clearValues()
        let reply = await write(request)
        request.removeAll()
        return reply
    }

    func setup() async -> [String: Any] {
        guard let passphrase = await presenter.askNewPassphrase() else { return Self.cancelledReply }
        var req: [String: Any] = ["type": "setup", "passphrase": passphrase]
        let o = await approval.run(req)
        req.removeAll()
        return outcomeReply(o)
    }

    // MARK: native → UI

    /// One BridgeEvent to the page (dropped until the page said `ready`; `ready` returns the selection itself).
    func push(_ event: [String: Any]) {
        guard pageReady, let webView else { return }
        if recordReplies { pushes.append(Log.json(event)) }
        Task { @MainActor in
            _ = try? await webView.callAsyncJavaScript("window.__secretsBridge.receive(event); return true",
                                                       arguments: ["event": event], in: nil, contentWorld: .page)
        }
    }
}

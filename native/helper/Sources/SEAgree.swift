import AppKit
import CryptoKit
import LocalAuthentication

/// `se-agree` (ARCHITECTURE §12.1): the approval or token panel → system Touch ID / password sheet → ECDH with the
/// Secure Enclave key → raw 32-byte shared secret and the panel's decision. The launcher check (Launcher.swift) has
/// already passed in main.swift before the request was read.
enum SEAgree {
    static let defaultTimeout: Double = 60
    static let maxTimeout: Double = 600
    static let maxReasonCharacters = 120

    struct Request: Decodable {
        let keyBlob: String
        let peerPublicKey: String
        let reason: String
        let panel: PanelRequest
        let timeoutS: Double?
        let windowAuth: WindowTrust.Process?

        enum CodingKeys: String, CodingKey {
            case keyBlob = "key_blob"
            case peerPublicKey = "peer_public_key"
            case reason
            case panel
            case timeoutS = "timeout_s"
            case windowAuth = "window_auth"
        }
    }

    /// Everything validated, the key loaded: nothing left that can fail
    /// before the user is asked.
    struct Prepared {
        let key: SecureEnclave.P256.KeyAgreement.PrivateKey
        let context: LAContext
        let peer: P256.KeyAgreement.PublicKey
        let panel: PanelModel
        let timeout: TimeInterval
        let windowAuth: WindowTrust.Process?
    }

    static func prepare(_ input: RequestInput) throws -> Prepared {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let blob = try Field.base64(req.keyBlob, field: "key_blob", maxLength: SecureEnclaveKeys.maxBlobBytes)
        let peer = try Field.p256PublicKey(req.peerPublicKey, field: "peer_public_key")
        let reason = try Field.text(req.reason, field: "reason", max: maxReasonCharacters, allowEmpty: false)
        let timeout = try Field.seconds(req.timeoutS, field: "timeout_s", default: defaultTimeout, max: maxTimeout)
        let panel = try PanelModel(validating: req.panel)
        if let window = req.windowAuth {
            guard case .approval(let approval) = panel, approval.verified, approval.agent == nil,
                  ["window_session", "get"].contains(approval.op), approval.durations.isEmpty,
                  WindowTrust.attests(window) else {
                throw HelperError(.untrustedLauncher, "direct authentication requires the verified native window")
            }
        }

        guard SecureEnclave.isAvailable else {
            throw HelperError(.seUnavailable, "this Mac has no Secure Enclave")
        }
        guard Probe.hasConsoleGUISession() else {
            throw HelperError(.noGUI, "no WindowServer session on the console: cannot ask the user")
        }
        let context = LAContext()
        context.localizedReason = DisplayText.sanitize(reason, maxCharacters: maxReasonCharacters)
        let key = try SecureEnclaveKeys.load(blob: blob, context: context)
        return Prepared(key: key, context: context, peer: peer, panel: panel, timeout: timeout, windowAuth: req.windowAuth)
    }

    @MainActor
    static func run(_ input: RequestInput) -> Never {
        let prepared: Prepared
        do {
            prepared = try prepare(input)
        } catch let e as HelperError {
            Output.finish(e)
        } catch {
            Output.finish(HelperError(.internalError, "unexpected error while preparing se-agree"))
        }

        let session = AgreeSession(prepared)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.delegate = session   // weak: `session` is kept alive below
        withExtendedLifetime(session) {
            app.run()
        }
        Output.finish(HelperError(.internalError, "event loop ended unexpectedly"))
    }
}

/// Carries the panel's decision across the agreement's background hop (a plain value, never mutated).
private final class DecisionBox: @unchecked Sendable {
    let value: JSONValue
    init(_ value: JSONValue) { self.value = value }
}

/// Carries the key and its context to the background thread that performs
/// the (blocking, possibly minutes-long) key agreement. Only that thread uses
/// them until it reports back; the main thread may only `invalidate()` the
/// context, which LocalAuthentication documents as safe from any thread.
private final class AgreementWork: @unchecked Sendable {
    let key: SecureEnclave.P256.KeyAgreement.PrivateKey
    let peer: P256.KeyAgreement.PublicKey
    let context: LAContext

    init(_ p: SEAgree.Prepared) {
        key = p.key
        peer = p.peer
        context = p.context
    }

    enum Outcome: Sendable {
        case shared(Data)
        case failed(AgreementFailure)
    }

    func perform() -> Outcome {
        do {
            let secret = try key.sharedSecretFromKeyAgreement(with: peer)
            return .shared(try SecureEnclaveKeys.rawBytes(of: secret))
        } catch let e as HelperError {
            return .failed(.failed(code: e.code, message: e.message))
        } catch {
            return .failed(AuthErrors.classify(error))
        }
    }
}

/// Drives one `se-agree`: the panel, then the key agreement, with one deadline
/// of `timeout_s` over both. Every path ends in `finish`, which writes the
/// single response line and exits.
@MainActor
private final class AgreeSession: NSObject, NSApplicationDelegate {
    /// After the deadline invalidates the LAContext, how long to wait for the
    /// agreement to return before answering `timeout` regardless.
    static let cancelGrace: TimeInterval = 2

    private enum Phase { case idle, panel, agreement, done }

    private let work: AgreementWork
    private let panelModel: PanelModel
    private let timeout: TimeInterval
    private let windowAuth: WindowTrust.Process?
    private var phase = Phase.idle
    private var timedOut = false
    private var panel: ConsentPanel?
    private var tokenPanel: ElectronTokenPanel?
    private var signalSources: [any DispatchSourceSignal] = []

    init(_ prepared: SEAgree.Prepared) {
        work = AgreementWork(prepared)
        panelModel = prepared.panel
        timeout = prepared.timeout
        windowAuth = prepared.windowAuth
        super.init()
        // The agent sends SIGTERM when the request's client went away: close
        // the panel or the system sheet and answer denied/cancelled at once.
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated { self?.terminated() }
            }
            source.resume()
            signalSources.append(source)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        begin()
    }

    func begin() {
        guard phase == .idle else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
            MainActor.assumeIsolated { self?.deadlineReached() }
        }
        if windowAuth != nil {
            // The native window yielded activation to this helper. Accept that handoff before asking the system
            // for Touch ID; the old consent panel did this, but direct authentication deliberately has no panel.
            if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
            startAgreement(decision: Decision.once)
            return
        }
        phase = .panel
        if case .token(let token) = panelModel, let panel = ElectronTokenPanel(token: token) {
            tokenPanel = panel
            panel.show { [weak self] result in
                self?.tokenPanel = nil
                switch result {
                case .failure(let error): self?.finish(Response.error(error))
                case .success(let outcome):
                    if case .approve = outcome { NSApp.activate(ignoringOtherApps: true) }
                    self?.panelDecided(outcome)
                }
            }
            return
        }
        let panel = ConsentPanel(model: panelModel)
        self.panel = panel
        panel.show { [weak self] decision in
            self?.panelDecided(decision)
        }
    }

    private func panelDecided(_ outcome: PanelForm.Outcome) {
        guard phase == .panel else { return }
        panel = nil
        switch outcome {
        case .deny:
            finish(Response.denied(.user))
        case .approve(let decision):
            startAgreement(decision: decision)
        }
    }

    private func startAgreement(decision: JSONValue) {
        phase = .agreement
        let work = self.work
        let box = DecisionBox(decision)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let outcome = work.perform()
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.agreementFinished(outcome, decision: box.value) }
            }
        }
    }

    private func agreementFinished(_ outcome: AgreementWork.Outcome, decision: JSONValue) {
        guard phase == .agreement else { return }
        switch outcome {
        case .shared(var secret):
            if let windowAuth, !WindowTrust.attests(windowAuth) {
                secret.resetBytes(in: 0..<secret.count)
                finish(Response.denied(.cancelled))
            }
            // The user authenticated, even if it was at the last moment.
            finish(Response.shared(secret: secret, decision: decision))
        case .failed(let failure):
            if timedOut { finish(Response.denied(.timeout)) }
            switch failure {
            case .cancelled:
                finish(Response.denied(.cancelled))
            case .failed(let code, let message):
                Diagnostics.log("se-agree: \(code.rawValue): \(message)")
                finish(Response.error(HelperError(code, message)))
            }
        }
    }

    /// SIGTERM / SIGINT: nobody is waiting for the answer any more.
    private func terminated() {
        switch phase {
        case .done:
            return
        case .idle, .panel:
            tokenPanel?.dismiss()
            panel?.dismiss()
            panel = nil
        case .agreement:
            work.context.invalidate()   // dismisses the system sheet
        }
        finish(Response.denied(.cancelled))
    }

    private func deadlineReached() {
        switch phase {
        case .idle, .done:
            return
        case .panel:
            tokenPanel?.dismiss()
            panel?.dismiss()
            panel = nil
            finish(Response.denied(.timeout))
        case .agreement:
            timedOut = true
            work.context.invalidate()   // dismisses the system sheet; the agreement fails with appCancel
            DispatchQueue.main.asyncAfter(deadline: .now() + AgreeSession.cancelGrace) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.phase == .agreement else { return }
                    self.finish(Response.denied(.timeout))
                }
            }
        }
    }

    private func finish(_ response: JSONValue) -> Never {
        phase = .done
        Output.finish(response)
    }
}

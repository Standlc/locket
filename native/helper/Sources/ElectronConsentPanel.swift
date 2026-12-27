import AppKit
import Security

/// Called by Electron before it opens a consent window. Only a real se-agree of this installation can
/// start the genuine panel. The verifier checks its installation path, argv and running signature.
enum ConsentPanelLauncher {
    private static func helperRequirement(at path: String) -> SecRequirement? {
        if let team = CodeSigning.team {
            return CodeSigning.requirement(identifier: "com.locket.helper", team: team)
        }
        #if !LS_RELEASE
        var me: SecStaticCode?
        var information: CFDictionary?
        guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &me) == errSecSuccess,
              let me, SecCodeCopySigningInformation(me, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
              let hash = (information as? [String: Any])?[kSecCodeInfoUnique as String] as? Data,
              !hash.isEmpty else { return nil }
        let hex = hash.map { String(format: "%02x", $0) }.joined()
        return CodeSigning.requirement(CodeSigning.pinRequirementText(identifier: "com.locket.helper", cdhash: hex))
        #else
        return nil
        #endif
    }

    static func trusted() -> Bool {
        guard let electron = try? PeerIdentity.info(getppid()),
              let parent = try? PeerIdentity.info(electron.ppid), parent.uniqueid == electron.puniqueid,
              parent.uid == geteuid(), let exe = PeerIdentity.path(parent.pid),
              let own = PeerIdentity.path(getpid()), let real = LauncherCheck.realPath(own),
              Installation.of(helper: real) != nil, LauncherCheck.realPath(exe) == real,
              let args = PeerIdentity.procArgs(parent.pid).0, args.complete, args.argc == 2,
              args.argv.count == 2, args.argv[1] == "se-agree" else { return false }

        guard let req = helperRequirement(at: real),
              CodeSigning.validGuest(.pid(parent.pid), requirement: req, entitlements: [:]) != nil,
              let after = try? PeerIdentity.info(electron.ppid), WindowTrust.Process(parent).matches(after)
        else { return false }
        return true
    }
}

/// Swift owns the original validated model. Chromium returns selected indices and control values only.
/// The model constructs the decision (including the original wire names) before Touch ID starts.
struct TokenPanelAnswer: Decodable {
    let selected: [Int]
    let duration: String
    let amount: String
    let unit: String

    func decision(for token: TokenModel) -> JSONValue? {
        guard selected.count <= token.names.count, !selected.isEmpty,
              let duration = TokenDurationOption(rawValue: duration), let unit = CustomUnit(rawValue: unit),
              amount.utf8.count <= PanelLimits.customDigits else { return nil }
        let indices = Set(selected)
        guard indices.count == selected.count, indices.allSatisfy(token.names.indices.contains) else { return nil }
        var state = PanelModel.token(token).initialState()
        state.token = duration
        state.customUnit = unit
        state.customValue = amount
        state.ticked = token.names.indices.map(indices.contains)
        return PanelModel.token(token).decision(state)
    }
}

struct RunPanelAnswer: Decodable {
    let duration: String

    func decision(for run: ApprovalModel) -> JSONValue? {
        guard run.op == "run", duration == "once" else { return nil }
        return Decision.once
    }
}

struct RunPresentation: Encodable {
    let title: String
    let project: String?, env: String?, command: String?, cwd: String?, detail: String?
    let chain: String?, unverified: String?, agent: String?
    let names: [String], missing: [String], durations: [String]
    let maxMinutes: Int

    init(_ run: ApprovalModel) {
        title = run.title
        project = run.project
        env = run.env
        names = run.names
        missing = run.missing
        command = run.commandLine
        cwd = run.cwd.isEmpty ? nil : run.cwd
        detail = run.detail
        chain = run.chainLine
        unverified = run.unverifiedLine
        agent = run.agentLine
        durations = run.durations.map(\.rawValue)
        maxMinutes = run.maxMinutes
    }
}

private struct TokenPresentation: Encodable {
    let title: String, chain: String, bound: String, project: String, env: String, footer: String
    let rootPath: String?, cwd: String?, label: String?, noAgent: String?
    let names: [String]
    let duration: String, amount: String, unit: String

    init(_ token: TokenModel) {
        let state = PanelModel.token(token).initialState()
        title = token.title
        chain = token.chainLine
        bound = token.boundLine
        project = token.project
        env = token.env
        footer = TokenModel.footer
        rootPath = token.rootPath
        cwd = token.cwdLine
        label = token.labelLine
        noAgent = token.noAgentLine
        names = token.names
        duration = state.token.rawValue
        amount = state.customValue
        unit = state.customUnit.rawValue
    }
}

@MainActor
final class ElectronConsentPanel {
    private let child = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let candidate: WindowTrust.Candidate
    private let mode: WindowTrust.PanelMode
    private let presentation: any Encodable
    private let readDecision: (Data) throws -> JSONValue?
    private var delivered = false
    private var identity: WindowTrust.Process?
    private var onDecision: ((Result<PanelForm.Outcome, HelperError>) -> Void)?

    /// A source-only CLI checkout without the Electron build can still show the AppKit panel.
    init?(model: PanelModel) {
        switch model {
        case .token(let token):
            mode = .token
            presentation = TokenPresentation(token)
            readDecision = { try JSONDecoder().decode(TokenPanelAnswer.self, from: $0).decision(for: token) }
        case .approval(let run) where run.op == "run":
            mode = .run
            presentation = RunPresentation(run)
            readDecision = { try JSONDecoder().decode(RunPanelAnswer.self, from: $0).decision(for: run) }
        case .approval:
            return nil
        }
        guard let path = PeerIdentity.path(getpid()), let real = LauncherCheck.realPath(path),
              let candidate = WindowTrust.candidates(helper: real).first else { return nil }
        if case .development(let build) = candidate.form,
           (!FileManager.default.fileExists(atPath: build + "/main/main.mjs") || !FileManager.default.isExecutableFile(atPath: candidate.executable)) {
            return nil
        }
        self.candidate = candidate
    }

    func show(_ callback: @escaping (Result<PanelForm.Outcome, HelperError>) -> Void) {
        onDecision = callback
        child.executableURL = URL(fileURLWithPath: candidate.executable)
        child.arguments = mode.arguments(candidate.form)
        child.standardInput = input
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        // No environment-controlled module loading, Chromium switches, or secrets enter the Electron host.
        child.environment = ProcessInfo.processInfo.environment.filter {
            ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG"].contains($0.key) || $0.key.hasPrefix("LC_")
        }.merging(["PATH": "/usr/bin:/bin", "NODE_DISABLE_COMPILE_CACHE": "1"]) { _, value in value }
        do {
            try child.run()
            identity = try WindowTrust.Process(PeerIdentity.info(child.processIdentifier))
        } catch { failed("could not start the consent window"); return }

        let reader = output.fileHandleForReading
        Task.detached { [weak self] in
            var pending = Data()
            while true {
                let chunk = reader.availableData
                if chunk.isEmpty { break }
                pending.append(chunk)
                guard pending.count <= 8192 else { break }
                while let end = pending.firstIndex(of: 10) {
                    let line = Data(pending[..<end])
                    pending.removeSubrange(...end)
                    await self?.received(line)
                }
            }
            await self?.failed("the consent window closed before answering")
        }
    }

    private func received(_ line: Data) {
        guard onDecision != nil else { return }
        guard let identity, WindowTrust.attestsPanel(identity, mode: mode) else {
            finish(.failure(HelperError(.untrustedLauncher, "could not verify the consent window")))
            return
        }
        if !delivered {
            guard line == Data("ready".utf8), var data = try? JSONEncoder().encode(presentation)
            else { failed("the consent window could not receive its form"); return }
            delivered = true
            data.append(10)
            let writer = input.fileHandleForWriting
            // A large list can fill a pipe. Keep the main thread free to cancel or time out.
            Task.detached { [weak self, data] in
                do { try writer.write(contentsOf: data) } catch { await self?.failed("the consent window disconnected") }
            }
            return
        }
        if line == Data("null".utf8) { finish(.success(.deny)); return }
        guard let decision = try? readDecision(line) else { failed("invalid consent window answer"); return }
        finish(.success(.approve(decision)))
    }

    func dismiss() {
        onDecision = nil
        if child.isRunning { child.terminate() }
        try? input.fileHandleForWriting.close()
    }

    private func failed(_ message: String) { finish(.failure(HelperError(.internalError, message))) }

    private func finish(_ outcome: Result<PanelForm.Outcome, HelperError>) {
        guard let callback = onDecision else { return }
        dismiss()
        callback(outcome)
    }
}

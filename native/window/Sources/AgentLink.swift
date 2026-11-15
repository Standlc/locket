import AppKit
import Foundation

/// The host → agent link (ARCHITECTURE §15.2): one connection per request on `<home>/agent.sock`, protocol 2 framing,
/// the window's own caller context. When nothing answers, the host starts the agent from the saved command
/// (AgentStart), retries for 3 s, and otherwise reports the agent down; the next request tries again.
@MainActor
final class AgentLink {
    struct Failure: Error {
        let code: String
        let message: String
        let hints: [String]
    }

    nonisolated static let maxResponse = 16 * 1024 * 1024
    static let approvalTimeoutSeconds = 120     // the CLI's deadline for a request that can show a panel
    static let pollTimeoutSeconds = 15
    static let startWindowSeconds = 3.0
    /// An agent that dies at once is not restarted on every 2 s poll: at most one start per this many seconds.
    static let minSecondsBetweenStarts = 10.0

    let paths: HomePaths
    let bundlePath: String
    var command: () -> [String]
    /// `agent: up | down` for the page (only on a change).
    var onState: ((_ up: Bool) -> Void)?
    private(set) var up: Bool?
    private var starting: Task<Bool, Never>?
    private var lastStart: Date?
    private(set) var startsAttempted = 0
    private var children: [DispatchSourceProcess] = []

    init(paths: HomePaths, bundlePath: String, command: @escaping () -> [String]) {
        self.paths = paths
        self.bundlePath = bundlePath
        self.command = command
    }

    /// The window's caller (ARCHITECTURE §15.2): never anything the page sent.
    static func caller() -> [String: Any] {
        ["pid": Int(getpid()), "cwd": "/", "repo": NSNull(), "command": [String](), "tty": false, "gui": true, "client": "window"]
    }

    /// Sends `request` with `v` and `caller` set (any page-supplied ones were dropped before). The serialized line is
    /// zeroed after the write, the raw response after parsing.
    func send(_ request: [String: Any], timeout: Int) async -> Result<[String: Any], Failure> {
        var req = request
        req["v"] = HostInfo.protocolVersion
        req["caller"] = Self.caller()
        guard var line = J.encode(req) else { return .failure(Failure(code: "internal", message: "the request is not JSON", hints: [])) }
        defer { line.zero() }
        var result = await roundTrip(line, timeout: timeout)
        if case .failure(let e) = result, e.isNotListening {
            if await ensureAgent() { result = await roundTrip(line, timeout: timeout) }
        }
        switch result {
        case .failure(let e):
            if e.isNotListening {
                setUp(false)
                return .failure(downFailure())
            }
            if e.isTimeout {
                return .failure(Failure(code: "agent_unavailable", message: "the agent did not answer within \(timeout) s", hints: ["secrets doctor"]))
            }
            return .failure(Failure(code: "agent_unavailable", message: "the agent stopped while handling the request", hints: ["secrets doctor"]))
        case .success(var data):
            defer { data.zero() }
            setUp(true)
            guard let obj = J.parse(data), obj["type"] is String else {
                return .failure(Failure(code: "internal", message: "unreadable response from the agent", hints: []))
            }
            return .success(obj)
        }
    }

    private func roundTrip(_ line: Data, timeout: Int) async -> Result<Data, SocketError> {
        let path = paths.agentSocket
        return await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    cont.resume(returning: .success(try UnixSocket.roundTrip(path, line: line, timeoutSeconds: timeout, maxResponse: AgentLink.maxResponse)))
                } catch let e as SocketError {
                    cont.resume(returning: .failure(e))
                } catch {
                    cont.resume(returning: .failure(SocketError(op: "agent", code: EIO)))
                }
            }
        }
    }

    private func setUp(_ value: Bool) {
        guard up != value else { return }
        up = value
        onState?(value)
    }

    private func downFailure() -> Failure {
        switch AgentStart.decide(command(), bundle: bundlePath) {
        case .refuse:
            return Failure(code: "agent_unavailable", message: "the agent is not running; start it once from a terminal: secrets window",
                           hints: ["secrets window"])
        case .run:
            return Failure(code: "agent_unavailable", message: "the agent did not start",
                           hints: ["tail -n 40 '\(paths.agentLog.replacingOccurrences(of: "'", with: "'\\''"))'", "secrets doctor"])
        }
    }

    /// Starts the agent (once at a time) and waits up to 3 s for its socket. False when the saved command is refused
    /// or the agent did not come up.
    func ensureAgent() async -> Bool {
        if let starting { return await starting.value }
        let task = Task { @MainActor () -> Bool in
            defer { self.starting = nil }
            let decision = AgentStart.decide(self.command(), bundle: self.bundlePath)
            guard case .run(let argv) = decision else {
                if case .refuse(let why) = decision { Log.event("agent_start_refused", ["why": why]) }
                return false
            }
            if let last = self.lastStart, Date().timeIntervalSince(last) < Self.minSecondsBetweenStarts { return false }
            self.lastStart = Date()
            self.startsAttempted += 1
            guard let pid = AgentStart.spawn(argv: argv, env: AgentStart.environment(home: self.paths.home), log: self.paths.agentLog) else {
                return false
            }
            self.reap(pid)
            Log.event("agent_started", ["pid": Int(pid), "argc": argv.count])
            let path = self.paths.agentSocket
            let deadline = Date().addingTimeInterval(Self.startWindowSeconds)
            while Date() < deadline {
                let ok = await withCheckedContinuation { cont in
                    DispatchQueue.global().async { cont.resume(returning: UnixSocket.answers(path)) }
                }
                if ok { return true }
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
            return false
        }
        starting = task
        return await task.value
    }

    /// The agent is detached (its own session) but still our child until we exit: reap it when it ends. The handler
    /// runs on the main queue (it is main-actor code).
    private func reap(_ pid: pid_t) {
        let src = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        src.setEventHandler { [weak self, weak src] in
            var status: Int32 = 0
            waitpid(pid, &status, WNOHANG)
            src?.cancel()
            self?.children.removeAll { $0 === src }
        }
        src.resume()
        children.append(src)
        var status: Int32 = 0
        _ = waitpid(pid, &status, WNOHANG)     // already gone before the source was armed
    }
}

import Darwin
import Foundation

/// Single instance per state directory:
///   <home>/window.lock  flock(LOCK_EX|LOCK_NB) held for the process lifetime: the holder is THE window.
///   <home>/window.sock  0600 AF_UNIX socket the holder binds (after unlinking any stale one; only the lock holder
///                       ever binds, so there is no unlink/bind race between two starters).
/// A second invocation (the CLI, or a second copy of the app) connects, sends one `show` line, reads one reply line.
/// Only the same uid can connect (0600 file in a 0700 directory; getpeereid is checked as well).
enum SingleInstance {
    static func lockPath(_ home: String) -> String { home + "/window.lock" }
    static func socketPath(_ home: String) -> String { home + "/window.sock" }

    /// Returns the lock fd if this process is now the instance, nil if another process holds it.
    static func acquire(home: String) throws -> Int32? {
        let fd = open(lockPath(home), O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw SocketError(op: "open window.lock", code: errno) }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
        let e = errno
        close(fd)
        if e == EWOULDBLOCK { return nil }
        throw SocketError(op: "flock", code: e)
    }

    /// Client side: one `show` round trip to the running instance.
    static func sendShow(home: String, context: [String: Any], timeoutSeconds: Int = 10) throws -> [String: Any] {
        let msg: [String: Any] = ["v": 1, "type": "show", "context": context, "from": ["pid": Int(getpid())]]
        let line = try JSONSerialization.data(withJSONObject: msg, options: [.withoutEscapingSlashes])
        let reply = try UnixSocket.roundTrip(socketPath(home), line: line, timeoutSeconds: timeoutSeconds, maxResponse: 64 * 1024)
        return (try JSONSerialization.jsonObject(with: reply) as? [String: Any]) ?? ["type": "error", "message": "unreadable reply"]
    }
}

/// Server side: accept loop on a background thread; each request is handled on the main actor.
enum InstanceServer {
    @MainActor static var handler: (@MainActor (_ message: [String: Any]?, _ peerPid: pid_t) async -> [String: Any])?
    @MainActor static var boundPath: String?

    static func start(home: String) throws -> Int32 {
        let path = SingleInstance.socketPath(home)
        unlink(path)                       // stale from a crashed instance; we hold the lock, nobody else binds
        let fd = try UnixSocket.listen(path)
        Thread { acceptLoop(fd) }.start()
        return fd
    }

    private static func acceptLoop(_ listenFd: Int32) {
        while true {
            let c = accept(listenFd, nil, nil)
            if c < 0 {
                if errno == EINTR || errno == ECONNABORTED { continue }
                return
            }
            var on: Int32 = 1
            setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            UnixSocket.setTimeouts(c, seconds: 5)
            let peer = UnixSocket.peer(c)
            guard peer.uid == getuid() else {
                close(c)
                continue
            }
            let line = try? UnixSocket.readLine(c, max: 64 * 1024)
            let pid = peer.pid
            DispatchQueue.main.async {
                MainActor.assumeIsolated { dispatch(fd: c, line: line, peerPid: pid) }
            }
        }
    }

    @MainActor private static func dispatch(fd: Int32, line: Data?, peerPid: pid_t) {
        let message = line.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        Task { @MainActor in
            let reply = await handler?(message, peerPid) ?? ["type": "error", "code": "not_ready"]
            let out = (Log.json(reply) + "\n").data(using: .utf8)!
            DispatchQueue.global().async {
                try? UnixSocket.writeAll(fd, out)
                close(fd)
            }
        }
    }

    @MainActor static func cleanup() {
        if let p = boundPath { unlink(p) }
        boundPath = nil
    }
}

import Darwin
import Foundation

/// Single instance per home (ARCHITECTURE §15.1):
///   <home>/window.lock  flock(LOCK_EX|LOCK_NB) held for the process lifetime: the holder is THE window.
///   <home>/window.sock  0600 AF_UNIX socket the holder binds after unlinking a stale one (only the lock holder ever
///                       binds, so two starters never race on unlink/bind), in the 0700 home.
/// Every connection's peer must have this uid (getpeereid); others are closed unread. One JSON line each way.
enum SingleInstance {
    /// The lock fd when this process is now the instance; nil when another process holds it.
    static func acquire(_ paths: HomePaths) throws -> Int32? {
        let fd = open(paths.windowLock, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw SocketError(op: "open window.lock", code: errno) }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
        let e = errno
        close(fd)
        if e == EWOULDBLOCK { return nil }
        throw SocketError(op: "flock window.lock", code: e)
    }

    /// Client side: one round trip to the running instance (a second copy handing off before any UI exists).
    static func send(_ paths: HomePaths, _ message: [String: Any], timeoutSeconds: Int = 10) throws -> [String: Any] {
        guard let line = J.encode(message) else { throw SocketError(op: "encode", code: EINVAL) }
        let reply = try UnixSocket.roundTrip(paths.windowSocket, line: line, timeoutSeconds: timeoutSeconds, maxResponse: 64 * 1024)
        return J.parse(reply) ?? ["type": "error", "message": "unreadable reply"]
    }
}

/// Server side: an accept loop on a background thread; each message is handled on the main actor.
enum InstanceServer {
    static let maxMessage = 64 * 1024
    @MainActor static var handler: (@MainActor (_ message: [String: Any]?, _ peerPid: pid_t) async -> [String: Any])?
    @MainActor static var boundPath: String?
    @MainActor private(set) static var refusedPeers = 0

    static func start(_ paths: HomePaths) throws -> Int32 {
        let path = paths.windowSocket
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
            _ = fcntl(c, F_SETFD, FD_CLOEXEC)
            var on: Int32 = 1
            setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            UnixSocket.setTimeouts(c, seconds: 5)
            let peer = UnixSocket.peer(c)
            guard peer.uid == getuid() else {
                close(c)
                DispatchQueue.main.async { MainActor.assumeIsolated { refusedPeers += 1 } }
                continue
            }
            let line = try? UnixSocket.readLine(c, max: maxMessage)
            let pid = peer.pid
            DispatchQueue.main.async {
                MainActor.assumeIsolated { dispatch(fd: c, line: line, peerPid: pid) }
            }
        }
    }

    @MainActor private static func dispatch(fd: Int32, line: Data?, peerPid: pid_t) {
        let message = line.flatMap { J.parse($0) }
        Task { @MainActor in
            let reply = await handler?(message, peerPid) ?? ["type": "error", "message": "not ready"]
            let out = Data((Log.json(reply) + "\n").utf8)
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

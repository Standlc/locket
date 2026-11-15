import Darwin
import Foundation

struct SocketError: Error, CustomStringConvertible {
    let op: String
    let code: Int32
    var description: String { "\(op): \(String(cString: strerror(code))) (\(code))" }
    /// Nothing listens there (no socket file, or a stale one): the agent or the window is not running.
    var isNotListening: Bool { code == ENOENT || code == ECONNREFUSED || code == ENOTSOCK }
    var isTimeout: Bool { code == EAGAIN || code == EWOULDBLOCK || code == ETIMEDOUT }
}

/// Minimal blocking AF_UNIX helpers (ported from native/spike-window). Callers run them off the main thread.
enum UnixSocket {
    static func address(_ path: String) throws -> sockaddr_un {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        let capacity = MemoryLayout.size(ofValue: addr.sun_path)
        guard bytes.count < capacity else { throw SocketError(op: "path longer than \(capacity - 1) bytes", code: ENAMETOOLONG) }
        withUnsafeMutableBytes(of: &addr.sun_path) { buf in
            buf.copyBytes(from: bytes)
            buf[bytes.count] = 0
        }
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        return addr
    }

    static func newSocket() throws -> Int32 {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw SocketError(op: "socket", code: errno) }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        return fd
    }

    static func connect(_ path: String, timeoutSeconds: Int) throws -> Int32 {
        var addr = try address(path)
        let fd = try newSocket()
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        if rc != 0 {
            let e = errno
            close(fd)
            throw SocketError(op: "connect", code: e)
        }
        setTimeouts(fd, seconds: timeoutSeconds)
        return fd
    }

    static func setTimeouts(_ fd: Int32, seconds: Int) {
        var tv = timeval(tv_sec: seconds, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    }

    /// A listening socket readable and writable by the owner only (umask around bind, chmod as a backstop).
    static func listen(_ path: String) throws -> Int32 {
        var addr = try address(path)
        let fd = try newSocket()
        let old = umask(0o177)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        let bindErrno = errno
        umask(old)
        guard rc == 0 else { close(fd); throw SocketError(op: "bind", code: bindErrno) }
        chmod(path, 0o600)
        guard Darwin.listen(fd, 16) == 0 else { let e = errno; close(fd); throw SocketError(op: "listen", code: e) }
        return fd
    }

    static func writeAll(_ fd: Int32, _ data: Data) throws {
        try data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.baseAddress else { return }
            var off = 0
            while off < raw.count {
                let n = Darwin.write(fd, base + off, raw.count - off)
                if n < 0 {
                    if errno == EINTR { continue }
                    throw SocketError(op: "write", code: errno)
                }
                off += n
            }
        }
    }

    /// Reads up to the first "\n" (excluded). EOF before a newline is an error, as for the TypeScript client.
    static func readLine(_ fd: Int32, max: Int) throws -> Data {
        var out = Data()
        var buf = [UInt8](repeating: 0, count: 64 * 1024)
        defer { for i in buf.indices { buf[i] = 0 } }
        while true {
            let n = buf.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress!, $0.count) }
            if n < 0 {
                if errno == EINTR { continue }
                throw SocketError(op: "read", code: errno)
            }
            if n == 0 { throw SocketError(op: "read (closed before a newline)", code: ECONNRESET) }
            if let i = buf[0..<n].firstIndex(of: 0x0A) {
                out.append(contentsOf: buf[0..<i])
                return out
            }
            out.append(contentsOf: buf[0..<n])
            if out.count > max { throw SocketError(op: "read (line too long)", code: EMSGSIZE) }
        }
    }

    /// One request per connection, newline-delimited JSON: the agent's framing (src/protocol.ts). `line` is not
    /// modified; the caller zeroes it.
    static func roundTrip(_ path: String, line: Data, timeoutSeconds: Int, maxResponse: Int) throws -> Data {
        let fd = try connect(path, timeoutSeconds: timeoutSeconds)
        defer { close(fd) }
        try writeAll(fd, line)
        try writeAll(fd, Data([0x0A]))
        return try readLine(fd, max: maxResponse)
    }

    /// Something answers a connect on `path` (the agent or the window is up).
    static func answers(_ path: String) -> Bool {
        guard let fd = try? connect(path, timeoutSeconds: 1) else { return false }
        close(fd)
        return true
    }

    static func peer(_ fd: Int32) -> (uid: uid_t, pid: pid_t) {
        var uid: uid_t = 0, gid: gid_t = 0
        if getpeereid(fd, &uid, &gid) != 0 { uid = uid_t.max }
        var pid: pid_t = -1
        var len = socklen_t(MemoryLayout<pid_t>.size)
        if getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) != 0 { pid = -1 }
        return (uid, pid)
    }
}

extension Data {
    /// Overwrites the bytes (request and response buffers that carried a value or a passphrase).
    mutating func zero() {
        guard !isEmpty else { return }
        resetBytes(in: 0..<count)
    }
}

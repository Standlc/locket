import Darwin
import Foundation

/// `peer` (ARCHITECTURE §12.2; a port of native/spike-peer/swift/PeerIdentity.swift): the kernel identity of the
/// process at the other end of the accepted socket passed as fd 3, and its verified ancestry up to launchd.
///
/// - The peer is named by the socket's audit token (`getsockopt(LOCAL_PEERTOKEN)`: pid, pidversion, euid…), never by
///   `LOCAL_PEERPID`. The kernel looks the token up at query time (the last process that used the socket), which is
///   why the daemon captures it as soon as the request line arrives (§8.1).
/// - Per process: `proc_pidinfo` flavor 18 (`PROC_PIDT_BSDINFOWITHUNIQID`: ppid, uid, start, comm, name, uniqueid,
///   puniqueid, pidversion) in one call; for another uid's process (launchd, login: flavor 18 is EPERM) flavor 17
///   (uniqueid) + `PROC_PIDT_SHORTBSDINFO` + `kinfo_proc` (start time), with flavor 17 read again afterwards so that a
///   pid changing hands in between is noticed. Flavors 17 and 18 are private: every read checks the size the kernel
///   copied, and a size that does not match is `peer_unavailable` (fail closed), never a guess.
/// - Each link is verified by uniqueid (the parent's uniqueid is the child's puniqueid), or is `adopted` (launchd took
///   a process whose real parent exited: tmux servers, nohup). chain[0] must still have the token's pidversion, before
///   and after the walk.
/// - `KERN_PROCARGS2` gives argv[0], an interpreter's script and which requested marker specs the environment matches.
///   Environment values never leave this process; the buffer holding them is zeroed. No area larger than kern.argmax
///   is ever parsed (procArgs: a read would return only its last bytes); the chain also takes an Apple binary's area
///   without its environment (`.lenient`), the rules of Launcher.swift and WindowTrust.swift only a whole one.
enum PeerIdentity {
    // Private libproc flavors (xnu bsd/sys/proc_info_private.h).
    static let pidUniqIdentifierInfo: Int32 = 17
    static let pidBsdInfoWithUniqId: Int32 = 18
    /// struct proc_uniqidentifierinfo: p_uuid[16], p_uniqueid, p_puniqueid, p_idversion (int32), p_orig_ppidversion
    /// (int32), p_reserve2, p_reserve3 (uint64 each).
    static let uniqSize = 56
    static let bsdSize = MemoryLayout<proc_bsdinfo>.size
    static let maxDepth = 64
    /// helper.ts parsePeerAnswer bounds every string to 1024 UTF-8 bytes.
    static let maxStringBytes = 1024
    /// argv entries looked at (argv[0] and an interpreter's script come first in practice).
    static let maxArgs = 64
    static let zombie: UInt32 = 5   // SZOMB

    struct Token {
        var pid: Int32, pidversion: Int32, euid: UInt32, egid: UInt32, ruid: UInt32, rgid: UInt32, auid: UInt32
        var asid: Int32
        var auditData: Data
    }

    struct Info {
        var pid: Int32 = 0, ppid: Int32 = 0, uid: UInt32 = 0, status: UInt32 = 0
        var pidversion: Int32 = 0, uniqueid: UInt64 = 0, puniqueid: UInt64 = 0, startUs: UInt64 = 0
        var comm = "", name = ""
    }

    /// Why a process could not be read: it is gone (or invisible), or the private struct layout is not the one this
    /// build knows (a future macOS): the latter is never mistaken for "gone".
    enum ReadFailure: Error {
        case gone(Int32)
        case layout(String)
    }

    struct ProcArgs {
        var argc = 0
        var complete = true
        /// argv[0...] (at most maxArgs), each cut to maxStringBytes.
        var argv: [String] = []
        var envCount = 0
    }

    // MARK: socket

    /// The audit token of fd's peer. `.gone` when the peer has gone (ENOTCONN: closed; EINVAL: the last process that
    /// used the socket exited); a `peer_unavailable` error for anything that is not a connected AF_UNIX stream socket.
    enum TokenResult {
        case token(Token)
        case gone
        case unavailable(HelperError)
    }

    static func token(fd: Int32) -> TokenResult {
        var st = stat()
        guard fstat(fd, &st) == 0 else {
            return .unavailable(HelperError(.peerUnavailable, "fd \(fd) is not open", errno: errno))
        }
        guard (st.st_mode & S_IFMT) == S_IFSOCK else {
            return .unavailable(HelperError(.peerUnavailable, "fd \(fd) is not a socket", errno: ENOTSOCK))
        }
        var addr = sockaddr_storage()
        var alen = socklen_t(MemoryLayout<sockaddr_storage>.size)
        let named = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &alen) }
        }
        guard named == 0 else {
            return .unavailable(HelperError(.peerUnavailable, "getsockname on fd \(fd) failed", errno: errno))
        }
        guard Int32(addr.ss_family) == AF_UNIX else {
            return .unavailable(HelperError(.peerUnavailable, "fd \(fd) is not an AF_UNIX socket", errno: EAFNOSUPPORT))
        }
        var kind: Int32 = 0
        var klen = socklen_t(MemoryLayout<Int32>.size)
        guard getsockopt(fd, SOL_SOCKET, SO_TYPE, &kind, &klen) == 0 else {
            return .unavailable(HelperError(.peerUnavailable, "SO_TYPE on fd \(fd) failed", errno: errno))
        }
        guard kind == SOCK_STREAM else {
            return .unavailable(HelperError(.peerUnavailable, "fd \(fd) is not a stream socket", errno: EPROTOTYPE))
        }
        // SO_ACCEPTCONN cannot be read with getsockopt on Darwin (ENOPROTOOPT); the socket's options come from
        // libproc's public PROC_PIDFDSOCKETINFO instead.
        var info = socket_fdinfo()
        let infoSize = MemoryLayout<socket_fdinfo>.size
        let n = proc_pidfdinfo(getpid(), fd, PROC_PIDFDSOCKETINFO, &info, Int32(infoSize))
        if n > 0 && n != Int32(infoSize) {
            return .unavailable(HelperError(.peerUnavailable,
                "PROC_PIDFDSOCKETINFO returned \(n) bytes, expected \(infoSize)", errno: 0))
        }
        if n == Int32(infoSize) && (Int32(info.psi.soi_options) & SO_ACCEPTCONN) != 0 {
            return .unavailable(HelperError(.peerUnavailable, "fd \(fd) is a listening socket, not a connection", errno: EINVAL))
        }

        var tok = audit_token_t()
        var len = socklen_t(MemoryLayout<audit_token_t>.size)
        guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &tok, &len) == 0 else {
            let e = errno
            if e == ENOTCONN || e == EINVAL { return .gone }
            return .unavailable(HelperError(.peerUnavailable, "LOCAL_PEERTOKEN failed", errno: e))
        }
        guard Int(len) == MemoryLayout<audit_token_t>.size else {
            return .unavailable(HelperError(.peerUnavailable,
                "LOCAL_PEERTOKEN returned \(len) bytes, expected \(MemoryLayout<audit_token_t>.size)", errno: 0))
        }
        let v = tok.val   // libbsm: auid, euid, egid, ruid, rgid, pid, asid, pidversion
        return .token(Token(pid: Int32(bitPattern: v.5), pidversion: Int32(bitPattern: v.7), euid: v.1, egid: v.2,
                            ruid: v.3, rgid: v.4, auid: v.0, asid: Int32(bitPattern: v.6), auditData: withUnsafeBytes(of: tok) { Data($0) }))
    }

    // MARK: process

    private static func cString<T>(_ tuple: T) -> String {
        withUnsafeBytes(of: tuple) { raw in
            String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
        }
    }

    /// Flavor 17: (uniqueid, puniqueid, pidversion).
    private static func uniq(_ pid: Int32) throws(ReadFailure) -> (UInt64, UInt64, Int32) {
        var buf = [UInt8](repeating: 0, count: uniqSize)
        errno = 0
        let n = buf.withUnsafeMutableBytes { proc_pidinfo(pid, pidUniqIdentifierInfo, 0, $0.baseAddress, Int32(uniqSize)) }
        if n <= 0 { throw failure(errno, flavor: 17, size: uniqSize) }
        guard n == Int32(uniqSize) else { throw .layout("proc_pidinfo flavor 17 returned \(n) bytes, expected \(uniqSize)") }
        return buf.withUnsafeBytes {
            ($0.loadUnaligned(fromByteOffset: 16, as: UInt64.self), $0.loadUnaligned(fromByteOffset: 24, as: UInt64.self),
             $0.loadUnaligned(fromByteOffset: 32, as: Int32.self))
        }
    }

    /// proc_pidinfo failed with `e`: ENOMEM / EOVERFLOW (our buffer is smaller than the kernel's struct) and EINVAL (an
    /// unknown flavor) mean the layout changed; anything else means the process is gone or invisible.
    private static func failure(_ e: Int32, flavor: Int32, size: Int) -> ReadFailure {
        switch e {
        case ENOMEM, EOVERFLOW, EINVAL:
            return .layout("proc_pidinfo flavor \(flavor) refused a \(size)-byte buffer (errno \(e))")
        case 0:
            return .gone(ESRCH)
        default:
            return .gone(e)
        }
    }

    /// One syscall for a same-uid process; another uid's (login, launchd) through flavor 17 + short info + kinfo,
    /// bracketed by two uniqueid reads so that a pid changing hands in between is noticed.
    static func info(_ pid: Int32) throws(ReadFailure) -> Info {
        guard pid > 0 else { throw .gone(ESRCH) }
        let size = bsdSize + uniqSize
        var buf = [UInt8](repeating: 0, count: size)
        errno = 0
        let n = buf.withUnsafeMutableBytes { proc_pidinfo(pid, pidBsdInfoWithUniqId, 0, $0.baseAddress, Int32(size)) }
        if n <= 0 {
            let e = errno
            if e == EPERM { return try otherUid(pid) }
            throw failure(e, flavor: 18, size: size)
        }
        guard n == Int32(size) else { throw .layout("proc_pidinfo flavor 18 returned \(n) bytes, expected \(size)") }
        let bi = buf.withUnsafeBytes { $0.loadUnaligned(as: proc_bsdinfo.self) }
        var out = Info()
        out.pid = Int32(bitPattern: bi.pbi_pid)
        out.ppid = Int32(bitPattern: bi.pbi_ppid)
        out.uid = bi.pbi_uid
        out.status = bi.pbi_status
        out.startUs = bi.pbi_start_tvsec &* 1_000_000 &+ bi.pbi_start_tvusec
        out.comm = cString(bi.pbi_comm)
        out.name = cString(bi.pbi_name)
        buf.withUnsafeBytes {
            out.uniqueid = $0.loadUnaligned(fromByteOffset: bsdSize + 16, as: UInt64.self)
            out.puniqueid = $0.loadUnaligned(fromByteOffset: bsdSize + 24, as: UInt64.self)
            out.pidversion = $0.loadUnaligned(fromByteOffset: bsdSize + 32, as: Int32.self)
        }
        guard out.pid == pid else { throw .gone(ESRCH) }
        return out
    }

    private static func otherUid(_ pid: Int32) throws(ReadFailure) -> Info {
        let u1 = try uniq(pid)
        var si = proc_bsdshortinfo()
        let siSize = MemoryLayout<proc_bsdshortinfo>.size
        errno = 0
        let n = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &si, Int32(siSize))
        if n <= 0 { throw failure(errno, flavor: PROC_PIDT_SHORTBSDINFO, size: siSize) }
        guard n == Int32(siSize) else { throw .layout("PROC_PIDT_SHORTBSDINFO returned \(n) bytes, expected \(siSize)") }
        var kp = kinfo_proc()
        var sz = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &kp, &sz, nil, 0) == 0 else { throw .gone(errno == 0 ? ESRCH : errno) }
        // A pid that does not exist gives size 0; a struct the kernel changed gives another size.
        guard sz != 0 else { throw .gone(ESRCH) }
        guard sz == MemoryLayout<kinfo_proc>.stride else {
            throw .layout("KERN_PROC_PID returned \(sz) bytes, expected \(MemoryLayout<kinfo_proc>.stride)")
        }
        guard kp.kp_proc.p_pid == pid else { throw .gone(ESRCH) }
        let u2 = try uniq(pid)
        guard u2.0 == u1.0 else { throw .gone(ESRCH) }
        var out = Info()
        out.pid = pid
        out.ppid = Int32(bitPattern: si.pbsi_ppid)
        out.uid = si.pbsi_uid
        out.status = si.pbsi_status
        let st = kp.kp_proc.p_un.__p_starttime
        out.startUs = UInt64(st.tv_sec) &* 1_000_000 &+ UInt64(st.tv_usec)
        out.comm = cString(si.pbsi_comm)
        out.name = out.comm
        (out.uniqueid, out.puniqueid, out.pidversion) = u1
        return out
    }

    /// proc_pidpath (symlinks resolved), cut to maxStringBytes; nil when unreadable.
    static func path(_ pid: Int32) -> String? {
        let capacity = 4 * Int(MAXPATHLEN)   // PROC_PIDPATHINFO_MAXSIZE
        var buf = [UInt8](repeating: 0, count: capacity)
        let n = buf.withUnsafeMutableBytes { proc_pidpath(pid, $0.baseAddress, UInt32(capacity)) }
        guard n > 0 else { return nil }
        return bounded(String(decoding: buf.prefix(Int(n)), as: UTF8.self))
    }

    /// At most `maxBytes` UTF-8 bytes, cut at a character boundary.
    static func bounded(_ s: String, maxBytes: Int = maxStringBytes) -> String {
        guard s.utf8.count > maxBytes else { return s }
        var out = ""
        var used = 0
        for c in s {
            let n = String(c).utf8.count
            if used + n > maxBytes { break }
            out.append(c)
            used += n
        }
        return out
    }

    private static let argmax: Int = {
        var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
        var v: Int32 = 0
        var sz = MemoryLayout<Int32>.size
        return sysctl(&mib, 2, &v, &sz, nil, 0) == 0 && v > 0 ? Int(v) : 1 << 20
    }()

    /// What procArgs accepts as a read. Neither ever reads part of an area larger than kern.argmax (E2BIG): exec
    /// allows argv and envp up to ARG_MAX and puts the exec path, its padding and the apple strings on top, so an
    /// area can be a few hundred bytes larger, and a read of argmax bytes then succeeds with argc followed by the
    /// area's LAST argmax - 4 bytes. The exec path, argv and the first variables are dropped and the parse starts
    /// inside a string the process chose, so what follows can read as a forged `node <entry>` and a clean environment
    /// (test.sh shows a helper without this rule accepting one). Nor a read longer than the size the query reported
    /// (EOVERFLOW): the area changed since (an exec in between, which the callers' pidversion checks catch as well),
    /// and the read gets a page more room than reported (within argmax) so that this is seen.
    enum Extent {
        /// The whole area or nothing: the launcher check, the window attestation and debug-trust, whose rules must
        /// see every string. The read must return exactly the size the query reported (EOVERFLOW otherwise).
        case whole
        /// Also a read shorter than reported: the informational `peer` chain (argv[0], an interpreter's script,
        /// markers). The kernel omits an Apple platform binary's environment (and reports its size rounded up to 4).
        case lenient
    }

    /// procArgs' own errors.
    static let areaTooLarge = E2BIG
    static let areaNotRead = EOVERFLOW

    /// A refusal's text for procArgs' errno `e` (the parent's area, for the launcher check and debug-trust).
    static func unreadableWhy(_ e: Int32) -> String {
        switch e {
        case areaTooLarge:
            return "the parent's argument and environment area is larger than kern.argmax, so it cannot be read to its end"
        case areaNotRead:
            return "the parent's argument and environment area was not read whole (an Apple binary, or it changed)"
        default:
            return "cannot read the parent's command line (errno \(e))"
        }
    }

    /// `KERN_PROCARGS2` of `pid`: argc, argv (at most maxArgs, each cut) and the number of environment strings; each
    /// environment string is handed to `onEnv` as raw bytes (`NAME=VALUE`) and never copied out. The buffer is
    /// zeroed before returning. Fails (errno) for another uid's process, and as Extent says; an Apple platform binary
    /// reads with an empty environment (`.lenient`) or not at all (`.whole`).
    ///
    /// The environment ends at the first empty string, but an empty string inside envp hides every variable after it
    /// from that reading while getenv still finds them. `onTrailing`, when given, gets every non-empty string after
    /// that end, up to the end of the area: such hidden variables, then the kernel's `apple` strings (lowercase
    /// `key=value`, some zeroed by libSystem at startup).
    static func procArgs(_ pid: Int32, extent: Extent = .whole, argvPrefix: Int? = nil,
                         onEnv: (ArraySlice<UInt8>) -> Void = { _ in },
                         onTrailing: ((ArraySlice<UInt8>) -> Void)? = nil) -> (ProcArgs?, Int32) {
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        // The size query first: the area is fixed at exec (argc, then the strings, 8-byte aligned).
        var want = 0
        guard sysctl(&mib, 3, nil, &want, nil, 0) == 0 else { return (nil, errno == 0 ? EINVAL : errno) }
        guard want >= 4 else { return (nil, EINVAL) }
        guard want <= argmax else { return (nil, areaTooLarge) }
        let capacity = min(want + Int(getpagesize()), argmax)
        var size = capacity
        var buf = [UInt8](repeating: 0, count: capacity)
        defer { buf.withUnsafeMutableBytes { _ = memset_s($0.baseAddress, $0.count, 0, $0.count) } }
        let r = buf.withUnsafeMutableBytes { sysctl(&mib, 3, $0.baseAddress, &size, nil, 0) }
        guard r == 0 else { return (nil, errno) }
        guard size >= 4 else { return (nil, EINVAL) }
        guard size == want || (extent == .lenient && size < want) else { return (nil, areaNotRead) }
        var out = ProcArgs()
        out.argc = Int(buf.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
        let keepArgs = argvPrefix ?? maxArgs
        if out.argc < 1 || (argvPrefix == nil && out.argc > maxArgs) { out.complete = false }
        var i = 4
        func nextString() -> ArraySlice<UInt8>? {
            guard i < size else { return nil }
            var j = i
            while j < size && buf[j] != 0 { j += 1 }
            if j == size { out.complete = false }
            let s = buf[i..<j]
            i = j + 1
            return s
        }
        _ = nextString()                              // exec path
        while i < size && buf[i] == 0 { i += 1 }      // padding
        for k in 0..<max(out.argc, 0) {
            guard let a = nextString() else { out.complete = false; break }
            if k < keepArgs {
                if argvPrefix != nil {
                    // Only the startup arguments are identity evidence. Read those exactly (including long bundle
                    // paths); tail arguments can contain arbitrary values and are never copied into Swift strings.
                    guard a.count < Int(PATH_MAX), let arg = String(bytes: a, encoding: .utf8) else {
                        out.complete = false
                        continue
                    }
                    out.argv.append(arg)
                } else {
                    if a.count > maxStringBytes { out.complete = false }
                    out.argv.append(bounded(String(decoding: a, as: UTF8.self)))
                }
            }
        }
        while i < size && buf[i] != 0 {
            guard let e = nextString() else { break }
            out.envCount += 1
            onEnv(e)
        }
        if let onTrailing {
            while i < size {
                if buf[i] == 0 { i += 1; continue }
                guard let s = nextString() else { break }
                onTrailing(s)
            }
        }
        return (out, 0)
    }

    // MARK: rules

    /// helper.ts / types.ts AGENT_INTERPRETERS: `basename(path)` or `comm` is one of these, or `python` followed by
    /// digits and dots, compared case-insensitively. Only an interpreter's script is reported.
    static let interpreters: Set<String> = ["node", "nodejs", "bun", "deno", "python", "python3", "ruby", "perl"]

    static func isInterpreterName(_ name: String) -> Bool {
        let n = name.lowercased()
        if interpreters.contains(n) { return true }
        guard n.hasPrefix("python") else { return false }
        let parts = n.dropFirst("python".count).split(separator: ".", omittingEmptySubsequences: false)
        return !parts.isEmpty && parts.allSatisfy { !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } }
    }

    static func isInterpreter(path: String?, comm: String) -> Bool {
        if let path, isInterpreterName((path as NSString).lastPathComponent) { return true }
        return isInterpreterName(comm)
    }

    /// Which of `specs` the environment string matches: `NAME=VALUE` exactly, or `NAME` present.
    static func match(_ entry: ArraySlice<UInt8>, specs: [[UInt8]], into matched: inout Set<Int>) {
        let nameEnd = entry.firstIndex(of: UInt8(ascii: "=")) ?? entry.endIndex
        for (k, spec) in specs.enumerated() where !matched.contains(k) {
            if spec.contains(UInt8(ascii: "=")) {
                if entry.elementsEqual(spec) { matched.insert(k) }
            } else if entry[entry.startIndex..<nameEnd].elementsEqual(spec) {
                matched.insert(k)
            }
        }
    }

    // MARK: JSON

    private static func u32(_ v: Int32) -> JSONValue { .int(Int(UInt32(bitPattern: v))) }
    private static func u64(_ v: UInt64) -> JSONValue { .int(Int(truncatingIfNeeded: v)) }

    /// One chain item, exactly types.ts ProcessInfo: pid, ppid, pidversion, uniqueid, puniqueid, start, uid, name,
    /// comm, path, argv0, script, env, markers, link.
    static func entry(_ p: Info, link: String, markers: [String]) -> JSONValue {
        let exe = path(p.pid)
        let specs = markers.map { Array($0.utf8) }
        var matched = Set<Int>()
        // Informational (agent detection, display): an Apple binary's area comes without its environment ('hidden').
        let (args, _) = procArgs(p.pid, extent: .lenient) { match($0, specs: specs, into: &matched) }
        let env: String
        var argv0: JSONValue = .null
        var script: JSONValue = .null
        var shown: [String] = []
        if let args {
            env = args.envCount > 0 ? "read" : "hidden"
            if let first = args.argv.first { argv0 = .string(first) }
            if isInterpreter(path: exe, comm: p.comm), let s = args.argv.dropFirst().first(where: { !$0.hasPrefix("-") }) {
                script = .string(s)
            }
            if args.envCount > 0 { shown = matched.sorted().map { markers[$0] } }
        } else {
            env = "unreadable"
        }
        return .object([
            ("pid", .int(Int(p.pid))),
            ("ppid", .int(Int(p.ppid))),
            ("pidversion", u32(p.pidversion)),
            ("uniqueid", u64(p.uniqueid)),
            ("puniqueid", u64(p.puniqueid)),
            ("start", u64(p.startUs)),
            ("uid", .int(Int(p.uid))),
            ("name", .string(bounded(p.name.isEmpty ? p.comm : p.name))),
            ("comm", .string(bounded(p.comm))),
            ("path", exe.map { .string($0) } ?? .null),
            ("argv0", argv0),
            ("script", script),
            ("env", .string(env)),
            ("markers", .array(shown.map { .string($0) })),
            ("link", .string(link)),
        ])
    }

    struct Chain {
        var entries: [JSONValue] = []
        var complete = false
        var reason: String?
    }

    /// The verified chain from `pid` to launchd. `pid_reused`: chain[0] does not have `expectPidversion` (before or
    /// after the walk); `peer_gone`: the peer is gone; `link_broken`: a parent is gone or its pid names another
    /// process; `too_deep`: more than 64 levels. Throws only for a struct layout this build does not know.
    static func chain(from pid: Int32, expectPidversion: Int32, markers: [String]) throws(ReadFailure) -> Chain {
        var out = Chain()
        var child: Info?
        var next = pid
        var first: Info?
        walk: for depth in 0..<maxDepth {
            let cur: Info
            do throws(ReadFailure) {
                cur = try info(next)
            } catch {
                if case .layout = error { throw error }
                out.reason = depth == 0 ? "peer_gone" : "link_broken"
                break walk
            }
            var link = "peer"
            if let c = child {
                if cur.uniqueid == c.puniqueid { link = "parent" }
                else if c.ppid == 1 && cur.pid == 1 { link = "adopted" }   // its real parent exited (tmux, nohup)
                else { out.reason = "link_broken"; break walk }
            } else {
                if cur.pidversion != expectPidversion { out.reason = "pid_reused"; break walk }
                first = cur
            }
            out.entries.append(entry(cur, link: link, markers: markers))
            if cur.pid == 1 || cur.ppid == 0 { out.complete = true; break walk }
            child = cur
            next = cur.ppid
        }
        if !out.complete && out.reason == nil { out.reason = "too_deep" }
        if out.complete, let first {
            // The peer must still be the process the token named (same image) after the walk.
            do throws(ReadFailure) {
                let again = try info(pid)
                if again.pidversion != expectPidversion || again.uniqueid != first.uniqueid {
                    out.complete = false
                    out.reason = "pid_reused"
                }
            } catch {
                if case .layout = error { throw error }
                out.complete = false
                out.reason = "peer_gone"
            }
        }
        return out
    }

    static func answer(token t: Token?, chain: Chain, nativeWindow: Bool = false, trustedCLI: Bool = false) -> JSONValue {
        let peer: JSONValue = t.map { t in
            .object([
                ("pid", .int(Int(t.pid))),
                ("pidversion", u32(t.pidversion)),
                ("euid", .int(Int(t.euid))),
                ("egid", .int(Int(t.egid))),
                ("ruid", .int(Int(t.ruid))),
                ("rgid", .int(Int(t.rgid))),
                ("auid", .int(Int(t.auid))),
                ("asid", .int(Int(t.asid))),
            ])
        } ?? .null
        return .object([
            (Key.type, .string(ResponseType.peer)),
            (Key.peer, peer),
            (Key.chain, .array(chain.entries)),
            (Key.complete, .bool(chain.complete)),
            (Key.reason, chain.reason.map { .string($0) } ?? .null),
            ("nativeWindow", .bool(nativeWindow)),
            ("trustedCLI", .bool(trustedCLI)),
        ])
    }

    struct Request: Decodable {
        let markers: [String]
    }

    /// LOCAL_PEERTOKEN identifies the process that last used the peer endpoint. A signed window may also
    /// write to inherited stderr. Require the actual connection to be open in its own non-stdio descriptor
    /// and exclude any stdio alias. libproc exposes opaque, comparable handles for both ends of a Unix socket.
    private static func windowOwnsConnection(_ peer: Token, fd: Int32) -> Bool {
        func socketInfo(_ pid: Int32, _ descriptor: Int32) -> socket_info? {
            var value = socket_fdinfo()
            let size = Int32(MemoryLayout<socket_fdinfo>.size)
            guard proc_pidfdinfo(pid, descriptor, PROC_PIDFDSOCKETINFO, &value, size) == size else { return nil }
            return value.psi
        }

        guard let local = socketInfo(getpid(), fd), local.soi_family == AF_UNIX,
              local.soi_type == SOCK_STREAM, local.soi_so != 0, local.soi_proto.pri_un.unsi_conn_so != 0
        else { return false }
        let stride = MemoryLayout<proc_fdinfo>.stride
        let estimate = Int(proc_pidinfo(peer.pid, PROC_PIDLISTFDS, 0, nil, 0))
        let limit = 8192
        guard estimate > 0, estimate <= limit * stride else { return false }
        var descriptors = [proc_fdinfo](repeating: proc_fdinfo(), count: min(limit + 1, estimate / stride + 32))
        let read = descriptors.withUnsafeMutableBytes {
            Int(proc_pidinfo(peer.pid, PROC_PIDLISTFDS, 0, $0.baseAddress, Int32($0.count)))
        }
        guard read > 0, read % stride == 0, read / stride < descriptors.count else { return false }
        var ownsEndpoint = false
        for entry in descriptors.prefix(read / stride) where entry.proc_fdtype == PROX_FDTYPE_SOCKET {
            guard let socket = socketInfo(peer.pid, entry.proc_fd) else {
                if entry.proc_fd <= STDERR_FILENO { return false }
                continue  // Another connection can close while the window is running.
            }
            if socket.soi_so == local.soi_proto.pri_un.unsi_conn_so {
                guard entry.proc_fd > STDERR_FILENO, socket.soi_family == AF_UNIX, socket.soi_type == SOCK_STREAM,
                      socket.soi_proto.pri_un.unsi_conn_so == local.soi_so else { return false }
                ownsEndpoint = true
            }
        }
        return ownsEndpoint
    }

    /// `peer`: `{"markers": [...]}` on stdin, the socket at fd 3, one answer line.
    static func run(_ input: RequestInput, fd: Int32 = 3) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let markers = try Field.markerSpecs(req.markers, field: "markers")
        switch token(fd: fd) {
        case .unavailable(let e):
            throw e
        case .gone:
            return answer(token: nil, chain: Chain(entries: [], complete: false, reason: "peer_gone"))
        case .token(let t):
            do throws(ReadFailure) {
                let walked = try chain(from: t.pid, expectPidversion: t.pidversion, markers: markers)
                let nativeWindow = walked.complete && WindowTrust.attests(t)
                    && (Installation.flavor != "release" || windowOwnsConnection(t, fd: fd))
                let trustedCLI = walked.complete && NodePeer.attests(t, role: .cli)
                if nativeWindow || trustedCLI {
                    guard case .token(let current) = token(fd: fd), current.auditData == t.auditData else {
                        return answer(token: nil, chain: Chain(entries: [], complete: false, reason: "peer_gone"))
                    }
                }
                return answer(token: t, chain: walked, nativeWindow: nativeWindow, trustedCLI: trustedCLI)
            } catch {
                switch error {
                case .layout(let message): throw HelperError(.peerUnavailable, message, errno: 0)
                case .gone(let e): throw HelperError(.peerUnavailable, "the process chain could not be read", errno: e)
                }
            }
        }
    }
}

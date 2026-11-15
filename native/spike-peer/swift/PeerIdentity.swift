import Darwin

// Production-shaped prototype of a `peer` helper subcommand (see ../README.md): the peer's audit token from the
// socket at fd 3, then the verified chain up to launchd. Same JSON shape as ../c/peercore.c.

enum PeerIdentity {
    // Private libproc flavors (xnu proc_info_private.h); every read checks the size the kernel copied.
    static let pidUniqIdentifierInfo: Int32 = 17
    static let pidBsdInfoWithUniqId: Int32 = 18
    static let uniqSize = 56            // uuid[16], uniqueid, puniqueid, idversion, orig_ppidversion, 2 x reserved
    static let bsdSize = MemoryLayout<proc_bsdinfo>.size

    struct Token {
        var pid: Int32, pidversion: Int32, euid: UInt32, egid: UInt32, ruid: UInt32, rgid: UInt32, auid: UInt32
        var asid: Int32
    }

    struct Info {
        var pid: Int32 = 0, ppid: Int32 = 0, uid: UInt32 = 0, status: UInt32 = 0
        var pidversion: Int32 = 0, uniqueid: UInt64 = 0, puniqueid: UInt64 = 0, startUs: UInt64 = 0
        var comm = "", name = ""
    }

    struct Args {
        var argc: Int32 = 0, envCount = 0, matched: [String] = [], argv0 = "", argv1 = ""
    }

    // MARK: socket

    static func token(fd: Int32) -> (Token?, Int32) {
        var tok = audit_token_t()
        var len = socklen_t(MemoryLayout<audit_token_t>.size)
        guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &tok, &len) == 0 else { return (nil, errno) }
        guard Int(len) == MemoryLayout<audit_token_t>.size else { return (nil, EINVAL) }
        let v = tok.val   // libbsm: auid, euid, egid, ruid, rgid, pid, asid, pidversion
        return (Token(pid: Int32(bitPattern: v.5), pidversion: Int32(bitPattern: v.7), euid: v.1, egid: v.2,
                      ruid: v.3, rgid: v.4, auid: v.0, asid: Int32(bitPattern: v.6)), 0)
    }

    // MARK: process

    private static func cString<T>(_ tuple: T) -> String {
        withUnsafeBytes(of: tuple) { raw in
            let bytes = raw.prefix { $0 != 0 }
            return String(decoding: bytes, as: UTF8.self)
        }
    }

    private static func uniq(_ pid: Int32) -> (UInt64, UInt64, Int32)? {
        var buf = [UInt8](repeating: 0, count: uniqSize)
        let n = buf.withUnsafeMutableBytes { proc_pidinfo(pid, pidUniqIdentifierInfo, 0, $0.baseAddress, Int32(uniqSize)) }
        guard n == Int32(uniqSize) else { return nil }
        return buf.withUnsafeBytes {
            ($0.loadUnaligned(fromByteOffset: 16, as: UInt64.self), $0.loadUnaligned(fromByteOffset: 24, as: UInt64.self),
             $0.loadUnaligned(fromByteOffset: 32, as: Int32.self))
        }
    }

    /// One syscall for a same-uid process; another uid's (login, launchd) through flavor 17 + short info + kinfo,
    /// bracketed by two uniqueid reads so that a pid changing hands in between is noticed.
    static func info(_ pid: Int32) -> (Info?, Int32) {
        let size = bsdSize + uniqSize
        var buf = [UInt8](repeating: 0, count: size)
        errno = 0
        let n = buf.withUnsafeMutableBytes { proc_pidinfo(pid, pidBsdInfoWithUniqId, 0, $0.baseAddress, Int32(size)) }
        if n <= 0 {
            let e = errno == 0 ? ESRCH : errno
            return e == EPERM ? otherUid(pid) : (nil, e)
        }
        guard n == Int32(size) else { return (nil, EINVAL) }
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
        return out.pid == pid ? (out, 0) : (nil, ESRCH)
    }

    private static func otherUid(_ pid: Int32) -> (Info?, Int32) {
        guard let u1 = uniq(pid) else { return (nil, errno == 0 ? ESRCH : errno) }
        var si = proc_bsdshortinfo()
        let n = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &si, Int32(MemoryLayout<proc_bsdshortinfo>.size))
        guard n == Int32(MemoryLayout<proc_bsdshortinfo>.size) else { return (nil, errno == 0 ? ESRCH : errno) }
        var kp = kinfo_proc()
        var sz = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &kp, &sz, nil, 0) == 0, sz == MemoryLayout<kinfo_proc>.stride, kp.kp_proc.p_pid == pid else {
            return (nil, ESRCH)
        }
        guard let u2 = uniq(pid), u2.0 == u1.0 else { return (nil, ESRCH) }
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
        return (out, 0)
    }

    static func path(_ pid: Int32) -> String? {
        var buf = [UInt8](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let n = buf.withUnsafeMutableBytes { proc_pidpath(pid, $0.baseAddress, UInt32(4 * MAXPATHLEN)) }
        guard n > 0 else { return nil }
        return String(decoding: buf.prefix(Int(n)), as: UTF8.self)
    }

    private static let argmax: Int = {
        var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
        var v: Int32 = 0
        var sz = MemoryLayout<Int32>.size
        return sysctl(&mib, 2, &v, &sz, nil, 0) == 0 && v > 0 ? Int(v) : 1 << 20
    }()

    /// argv[0], argv[1] and which marker specs ("NAME" or "NAME=VALUE") the environment matches. Values stay here.
    static func args(_ pid: Int32, markers: [String]) -> (Args?, Int32) {
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        // Size query first (the args area is fixed at exec); argmax if it grew or the query failed.
        var want = 0
        if sysctl(&mib, 3, nil, &want, nil, 0) != 0 || want == 0 || want > argmax { want = argmax }
        var size = want
        var buf = [UInt8](repeating: 0, count: want)
        var r = buf.withUnsafeMutableBytes { sysctl(&mib, 3, $0.baseAddress, &size, nil, 0) }
        if r != 0 && errno == ENOMEM && want < argmax {
            size = argmax
            buf = [UInt8](repeating: 0, count: argmax)
            r = buf.withUnsafeMutableBytes { sysctl(&mib, 3, $0.baseAddress, &size, nil, 0) }
        }
        guard r == 0 else { return (nil, errno) }
        defer { buf.withUnsafeMutableBytes { _ = memset($0.baseAddress, 0, $0.count) } }
        guard size >= 4 else { return (nil, EINVAL) }
        var out = Args()
        out.argc = buf.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }
        var i = 4
        func nextString() -> ArraySlice<UInt8>? {
            guard i < size else { return nil }
            var j = i
            while j < size && buf[j] != 0 { j += 1 }
            let s = buf[i..<j]
            i = j + 1
            return s
        }
        _ = nextString()                              // exec path
        while i < size && buf[i] == 0 { i += 1 }      // padding
        for k in 0..<Int(max(out.argc, 0)) {
            guard let a = nextString() else { break }
            if k == 0 { out.argv0 = String(decoding: a.prefix(255), as: UTF8.self) }
            if k == 1 { out.argv1 = String(decoding: a.prefix(511), as: UTF8.self) }
        }
        let specs = markers.map { Array($0.utf8) }
        var matched = Set<Int>()
        while i < size && buf[i] != 0 {
            guard let e = nextString() else { break }
            out.envCount += 1
            let nameEnd = e.firstIndex(of: UInt8(ascii: "=")) ?? e.endIndex
            for (k, spec) in specs.enumerated() where !matched.contains(k) {
                if spec.contains(UInt8(ascii: "=")) {
                    if e.elementsEqual(spec) { matched.insert(k) }
                } else if e[e.startIndex..<nameEnd].elementsEqual(spec) {
                    matched.insert(k)
                }
            }
        }
        out.matched = matched.sorted().map { markers[$0] }
        return (out, 0)
    }

    // MARK: JSON

    static func jstr(_ s: String) -> String {
        var o = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": o += "\\\""
            case "\\": o += "\\\\"
            default:
                if u.value < 0x20 || u.value == 0x7f {
                    let hex = Array("0123456789abcdef")
                    o += "\\u00" + String(hex[Int(u.value >> 4)]) + String(hex[Int(u.value & 15)])
                } else {
                    o.unicodeScalars.append(u)
                }
            }
        }
        return o + "\""
    }

    static let interpreters: Set<String> = ["node", "bun", "deno", "ruby", "perl", "Python"]

    static func entry(_ p: Info, link: String, markers: [String]) -> String {
        var o = "{\"pid\":\(p.pid),\"ppid\":\(p.ppid),\"pidversion\":\(p.pidversion),\"uniqueid\":\(p.uniqueid),"
        o += "\"puniqueid\":\(p.puniqueid),\"start\":\(p.startUs),\"uid\":\(p.uid),\"name\":\(jstr(p.name.isEmpty ? p.comm : p.name)),"
        o += "\"comm\":\(jstr(p.comm)),\"path\":\(path(p.pid).map(jstr) ?? "null")"
        let (a, e) = args(p.pid, markers: markers)
        if let a {
            o += ",\"argv0\":\(jstr(a.argv0))"
            if a.argc > 1 && (interpreters.contains(p.comm) || p.comm.hasPrefix("python")) { o += ",\"script\":\(jstr(a.argv1))" }
            o += ",\"env_count\":\(a.envCount),\"markers\":[\(a.matched.map(jstr).joined(separator: ","))]"
        } else {
            o += ",\"args_errno\":\(e),\"markers\":[]"
        }
        return o + ",\"link\":\(jstr(link))}"
    }

    /// `"chain":[...],"complete":..,"reason":..` (see peercore.h for the rules).
    static func chain(from pid: Int32, expectPidversion: Int32?, markers: [String], maxDepth: Int = 64) -> String {
        var entries: [String] = []
        var reason: String?
        var complete = false
        var child: Info?
        var next = pid
        var errorPid: Int32 = 0, errorNo: Int32 = 0
        for depth in 0..<maxDepth {
            let (got, e) = info(next)
            guard let cur = got else {
                reason = depth == 0 ? "peer_gone" : "link_broken"
                errorPid = next
                errorNo = e
                break
            }
            var link = "peer"
            if let c = child {
                if cur.uniqueid == c.puniqueid { link = "parent" }
                else if c.ppid == 1 && cur.pid == 1 { link = "adopted" }   // its real parent exited (tmux, nohup)
                else { reason = "link_broken"; break }
            } else if let v = expectPidversion, cur.pidversion != v {
                reason = "pid_reused"
                break
            }
            entries.append(entry(cur, link: link, markers: markers))
            if cur.pid == 1 || cur.ppid == 0 { complete = true; break }
            child = cur
            next = cur.ppid
        }
        if !complete && reason == nil { reason = "too_deep" }
        if complete, let v = expectPidversion {
            let (again, _) = info(pid)
            if again == nil { complete = false; reason = "peer_gone" }
            else if again!.pidversion != v { complete = false; reason = "pid_reused" }
        }
        var o = "\"chain\":[\(entries.joined(separator: ","))],\"complete\":\(complete),\"reason\":\(reason.map(jstr) ?? "null")"
        if errorNo != 0 { o += ",\"error\":{\"pid\":\(errorPid),\"errno\":\(errorNo)}" }
        return o
    }

    static func peer(fd: Int32, markers: [String]) -> String {
        let (t, e) = token(fd: fd)
        guard let t else {
            return "{\"type\":\"error\",\"code\":\"peer_token\",\"errno\":\(e)}"
        }
        var o = "{\"type\":\"peer\",\"peer\":{\"pid\":\(t.pid),\"pidversion\":\(t.pidversion),\"euid\":\(t.euid),"
        o += "\"egid\":\(t.egid),\"ruid\":\(t.ruid),\"rgid\":\(t.rgid),\"auid\":\(t.auid),\"asid\":\(t.asid)},"
        o += chain(from: t.pid, expectPidversion: t.pidversion, markers: markers)
        return o + "}"
    }
}

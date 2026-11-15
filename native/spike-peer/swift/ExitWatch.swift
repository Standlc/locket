import Darwin
import Foundation

// Prototype of exit detection for non-child processes (session roots): kqueue EVFILT_PROC/NOTE_EXIT, the same
// single-threaded kqueue also watching stdin. In production this folds into the helper's long-running `watch`.
//
// stdin, one JSON object per line:
//   {"op":"add","id":"t1","pid":123,"uniqueid":456}    watch pid 123 while it is still uniqueid 456
//   {"op":"remove","id":"t1"}
// stdout, one JSON object per line:
//   {"type":"ready"}
//   {"type":"watching","id":"t1","pid":123}
//   {"type":"exited","id":"t1","pid":123,"why":"exit"|"gone"}   gone: already exited, or the pid names another process
// EOF on stdin: exit 0.

enum ExitWatch {
    private static func emit(_ s: String) {
        let line = s + "\n"
        _ = line.withCString { write(1, $0, strlen($0)) }
    }

    static func run() -> Never {
        let kq = kqueue()
        guard kq >= 0 else { emit("{\"type\":\"error\",\"code\":\"kqueue\",\"errno\":\(errno)}"); exit(1) }
        var ev = kevent(ident: 0, filter: Int16(EVFILT_READ), flags: UInt16(EV_ADD), fflags: 0, data: 0, udata: nil)
        guard kevent(kq, &ev, 1, nil, 0, nil) == 0 else { emit("{\"type\":\"error\",\"code\":\"stdin\"}"); exit(1) }
        emit("{\"type\":\"ready\"}")

        var byPid: [Int32: Set<String>] = [:]
        var pidOf: [String: Int32] = [:]
        var pending: [UInt8] = []

        func exited(_ id: String, _ pid: Int32, _ why: String) {
            emit("{\"type\":\"exited\",\"id\":\(PeerIdentity.jstr(id)),\"pid\":\(pid),\"why\":\"\(why)\"}")
        }
        func drop(_ id: String) {
            guard let pid = pidOf.removeValue(forKey: id) else { return }
            byPid[pid]?.remove(id)
            if byPid[pid]?.isEmpty == true {
                byPid[pid] = nil
                var del = kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_DELETE), fflags: 0, data: 0, udata: nil)
                _ = kevent(kq, &del, 1, nil, 0, nil)
            }
        }
        func add(_ id: String, _ pid: Int32, _ uniqueid: UInt64) {
            drop(id)
            var e = kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD | EV_ONESHOT),
                           fflags: UInt32(NOTE_EXIT), data: 0, udata: nil)
            guard kevent(kq, &e, 1, nil, 0, nil) == 0 else { exited(id, pid, "gone"); return }
            // Armed first, verified second: if the pid already names another process, ours is gone.
            let (info, _) = PeerIdentity.info(pid)
            guard let info, info.uniqueid == uniqueid, info.status != 5 /* SZOMB */ else {
                if byPid[pid] == nil {
                    var del = kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_DELETE), fflags: 0, data: 0, udata: nil)
                    _ = kevent(kq, &del, 1, nil, 0, nil)
                }
                exited(id, pid, "gone")
                return
            }
            byPid[pid, default: []].insert(id)
            pidOf[id] = pid
            emit("{\"type\":\"watching\",\"id\":\(PeerIdentity.jstr(id)),\"pid\":\(pid)}")
        }
        func handle(_ line: [UInt8]) {
            guard let o = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any],
                  let op = o["op"] as? String, let id = o["id"] as? String else { return }
            if op == "add", let pid = (o["pid"] as? NSNumber)?.int32Value, let u = (o["uniqueid"] as? NSNumber)?.uint64Value {
                add(id, pid, u)
            } else if op == "remove" {
                drop(id)
            }
        }

        let capacity = 32
        let events = UnsafeMutablePointer<kevent>.allocate(capacity: capacity)
        while true {
            let n = kevent(kq, nil, 0, events, Int32(capacity), nil)
            if n < 0 { if errno == EINTR { continue }; exit(1) }
            for k in 0..<Int(n) {
                let e = events[k]
                if e.filter == Int16(EVFILT_READ) {
                    var buf = [UInt8](repeating: 0, count: 65536)
                    let r = read(0, &buf, buf.count)
                    if r == 0 { exit(0) }
                    if r < 0 { if errno == EAGAIN || errno == EINTR { continue }; exit(1) }
                    pending.append(contentsOf: buf[0..<r])
                    while let nl = pending.firstIndex(of: 0x0a) {
                        let line = Array(pending[..<nl])
                        pending.removeSubrange(...nl)
                        handle(line)
                    }
                    if pending.count > 65536 { pending.removeAll() }
                } else if e.filter == Int16(EVFILT_PROC), e.fflags & UInt32(NOTE_EXIT) != 0 {
                    let pid = Int32(e.ident)
                    for id in byPid[pid] ?? [] {
                        exited(id, pid, "exit")
                        pidOf[id] = nil
                    }
                    byPid[pid] = nil
                }
            }
        }
    }
}

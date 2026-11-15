import Darwin
import Foundation

// peer-helper: prototype of the subcommands load-secrets-helper would gain (see ../README.md).
//   peer-helper peer              request {"markers":[...]} on stdin, the socket at fd 3 → one JSON line
//   peer-helper chain PID [V]     the chain of PID (V: expected pidversion) → one JSON line
//   peer-helper exit-watch        long-running kqueue NOTE_EXIT watcher (ExitWatch.swift)

signal(SIGPIPE, SIG_IGN)
let argv = CommandLine.arguments

func markers(from data: Data) -> [String] {
    guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
    return ((o["markers"] as? [Any]) ?? []).compactMap { $0 as? String }.filter { !$0.isEmpty && $0.utf8.count <= 256 }.prefix(32).map { $0 }
}

func finish(_ s: String) -> Never {
    let line = s + "\n"
    _ = line.withCString { write(1, $0, strlen($0)) }
    exit(0)
}

switch argv.count > 1 ? argv[1] : "" {
case "peer":
    let req = FileHandle.standardInput.readDataToEndOfFile()
    let t0 = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
    var out = PeerIdentity.peer(fd: 3, markers: markers(from: req))
    close(3)
    let us = (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - t0) / 1000
    if out.hasSuffix("}") { out.removeLast(); out += ",\"us\":\(us)}" }
    finish(out)
case "chain" where argv.count >= 3:
    let pid = Int32(argv[2]) ?? -1
    let v = argv.count >= 4 ? Int32(argv[3]) : nil
    let req = FileHandle.standardInput.readDataToEndOfFile()
    finish("{\"type\":\"chain\"," + PeerIdentity.chain(from: pid, expectPidversion: v, markers: markers(from: req)) + "}")
case "exit-watch":
    ExitWatch.run()
default:
    FileHandle.standardError.write("usage: peer-helper peer|chain PID [PIDVERSION]|exit-watch\n".data(using: .utf8)!)
    exit(2)
}

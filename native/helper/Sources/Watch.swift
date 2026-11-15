import AppKit
import IOKit
import IOKit.pwr_mgt

/// `watch`: streams screen-lock / sleep / session events until stdin reaches
/// EOF. Uses no NSApplication (it also runs over SSH, where there is no
/// WindowServer connection to make), only notification centres and IOKit.
///
/// Protocol 2 (ARCHITECTURE §12.2): after `ready`, stdin lines
/// `{"op":"watch_pid","id":"…","pid":N,"uniqueid":U}` and `{"op":"unwatch_pid","id":"…"}` watch session roots for
/// exit; each ends in one `{"type":"event","event":"proc_exit","id":"…","why":"exit"|"gone"}` (ProcessWatches).
enum Watch {
    enum Event: String {
        case screenLocked = "screen_locked"
        case screenUnlocked = "screen_unlocked"
        case willSleep = "will_sleep"
        case didWake = "did_wake"
        case sessionResigned = "session_resigned"
        case sessionActive = "session_active"
    }

    @MainActor
    static func run(_ input: RequestInput) -> Never {
        do {
            _ = try RequestDecoder.decode(EmptyRequest.self, from: input)
        } catch let e as HelperError {
            Output.finish(e)
        } catch {
            Output.finish(HelperError(.internalError, "unexpected error"))
        }
        let watcher = Watcher()
        watcher.subscribe()
        let processes = ProcessWatches()
        guard Output.writeLine(Response.ready()) else { exit(1) }
        if input.reachedEOF { exit(0) }
        processes.feed(input.rest)
        watcher.readStdin(into: processes)
        MainLoop.runForever(keepingAlive: [watcher, processes])
    }
}

/// Session-root exit watches (a port of native/spike-peer/swift/ExitWatch.swift onto the main run loop): one
/// `DispatchSource.makeProcessSource` (kqueue EVFILT_PROC / NOTE_EXIT) per pid, armed first and verified second, so
/// a pid that is already gone, a zombie, or a pid that now names another process (another uniqueid) is reported
/// `gone` at once and a reused pid is never watched instead. Each id fires once. Malformed lines are ignored.
@MainActor
final class ProcessWatches {
    static let maxLineBytes = 64 * 1024
    static let maxWatches = 4096
    static let maxPid: Int32 = 99_999

    private struct Watched {
        let source: any DispatchSourceProcess
        var ids: [String: UInt64]
    }

    private var byPid: [Int32: Watched] = [:]
    private var pidOf: [String: Int32] = [:]
    private var pending = Data()

    private struct Line: Decodable {
        let op: String
        let id: String
        let pid: Int32?
        let uniqueid: UInt64?
    }

    /// Bytes from stdin; complete lines are handled in order.
    func feed(_ bytes: Data) {
        pending.append(bytes)
        while let nl = pending.firstIndex(of: 0x0A) {
            let line = pending[pending.startIndex..<nl]
            handle(Data(line))
            pending.removeSubrange(pending.startIndex...nl)
        }
        if pending.count > ProcessWatches.maxLineBytes { pending.removeAll() }
    }

    /// helper.ts WATCH_ID_RE: 1-64 of [A-Za-z0-9_-].
    static func isValidId(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        return !bytes.isEmpty && bytes.count <= 64 && bytes.allSatisfy {
            ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) || $0 == 0x5F || $0 == 0x2D
        }
    }

    private func handle(_ line: Data) {
        guard let l = try? JSONDecoder().decode(Line.self, from: line), ProcessWatches.isValidId(l.id) else { return }
        switch l.op {
        case "watch_pid":
            guard let pid = l.pid, pid >= 1, pid <= ProcessWatches.maxPid, let uniqueid = l.uniqueid else { return }
            add(l.id, pid: pid, uniqueid: uniqueid)
        case "unwatch_pid":
            drop(l.id)
        default:
            return
        }
    }

    private func add(_ id: String, pid: Int32, uniqueid: UInt64) {
        drop(id)
        guard pidOf.count < ProcessWatches.maxWatches else {
            emit(id, "gone")   // never silently unwatched: the daemon ends that session at once (fail closed)
            return
        }
        if byPid[pid] == nil {
            let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated { self?.exited(pid) }
            }
            source.resume()   // armed first ...
            byPid[pid] = Watched(source: source, ids: [:])
        }
        // ... verified second: still the process the daemon named, and not a zombie (its exit already happened).
        var alive = false
        if let info = try? PeerIdentity.info(pid), info.uniqueid == uniqueid, info.status != PeerIdentity.zombie {
            alive = true
        }
        guard alive else {
            cancelIfUnused(pid)
            emit(id, "gone")
            return
        }
        byPid[pid]?.ids[id] = uniqueid
        pidOf[id] = pid
    }

    private func drop(_ id: String) {
        guard let pid = pidOf.removeValue(forKey: id) else { return }
        byPid[pid]?.ids[id] = nil
        cancelIfUnused(pid)
    }

    private func cancelIfUnused(_ pid: Int32) {
        guard let w = byPid[pid], w.ids.isEmpty else { return }
        w.source.cancel()
        byPid[pid] = nil
    }

    private func exited(_ pid: Int32) {
        guard let w = byPid.removeValue(forKey: pid) else { return }
        w.source.cancel()
        for id in w.ids.keys.sorted() {
            pidOf[id] = nil
            emit(id, "exit")
        }
    }

    private func emit(_ id: String, _ why: String) {
        if !Output.writeLine(Response.procExit(id: id, why: why)) {
            exit(0)   // the agent is gone; nobody is listening
        }
    }
}

/// IOKit power callback state. The callback is a C function pointer and
/// cannot capture context; it only ever runs on the main run loop.
nonisolated(unsafe) private var powerRootPort: io_connect_t = 0
nonisolated(unsafe) private var powerEmit: ((Watch.Event) -> Void)?

private let kIOMessageCanSystemSleep: UInt32 = 0xE000_0270
private let kIOMessageSystemWillSleep: UInt32 = 0xE000_0280
private let kIOMessageSystemHasPoweredOn: UInt32 = 0xE000_0300

private let powerCallback: IOServiceInterestCallback = { _, _, messageType, argument in
    switch messageType {
    case kIOMessageCanSystemSleep:
        IOAllowPowerChange(powerRootPort, Int(bitPattern: argument))
    case kIOMessageSystemWillSleep:
        powerEmit?(.willSleep)          // written and flushed before sleep is allowed
        IOAllowPowerChange(powerRootPort, Int(bitPattern: argument))
    case kIOMessageSystemHasPoweredOn:
        powerEmit?(.didWake)
    default:
        break
    }
}

@MainActor
private final class Watcher {
    /// The same event from two channels (e.g. NSWorkspace and IOKit sleep)
    /// within this window is reported once.
    static let dedupeWindow: TimeInterval = 2

    private var observers: [(NotificationCenter, any NSObjectProtocol)] = []
    private var lastEvent: (Watch.Event, Date)?
    private var notifyPort: IONotificationPortRef?
    private var notifier: io_object_t = 0

    func subscribe() {
        let distributed = DistributedNotificationCenter.default()
        let distributedMap: [(String, Watch.Event)] = [
            ("com.apple.screenIsLocked", .screenLocked),
            ("com.apple.screenIsUnlocked", .screenUnlocked),
            ("com.apple.sessionDidMoveOffConsole", .sessionResigned),
            ("com.apple.sessionDidMoveOnConsole", .sessionActive),
        ]
        for (name, event) in distributedMap {
            observe(distributed, Notification.Name(name), event)
        }

        let workspace = NSWorkspace.shared.notificationCenter
        let workspaceMap: [(Notification.Name, Watch.Event)] = [
            (NSWorkspace.willSleepNotification, .willSleep),
            (NSWorkspace.didWakeNotification, .didWake),
            (NSWorkspace.sessionDidResignActiveNotification, .sessionResigned),
            (NSWorkspace.sessionDidBecomeActiveNotification, .sessionActive),
        ]
        for (name, event) in workspaceMap {
            observe(workspace, name, event)
        }

        powerEmit = { event in MainActor.assumeIsolated { Watcher.current?.emit(event) } }
        Watcher.current = self
        powerRootPort = IORegisterForSystemPower(nil, &notifyPort, powerCallback, &notifier)
        if powerRootPort != 0, let port = notifyPort {
            CFRunLoopAddSource(
                CFRunLoopGetMain(),
                IONotificationPortGetRunLoopSource(port).takeUnretainedValue(),
                .commonModes
            )
        } else {
            Diagnostics.log("watch: IORegisterForSystemPower failed; sleep events come from NSWorkspace only")
        }
    }

    static var current: Watcher?

    private func observe(_ center: NotificationCenter, _ name: Notification.Name, _ event: Watch.Event) {
        let token = center.addObserver(forName: name, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { Watcher.current?.emit(event) }
        }
        observers.append((center, token))
    }

    func emit(_ event: Watch.Event) {
        let now = Date()
        if let (last, at) = lastEvent, last == event, now.timeIntervalSince(at) < Watcher.dedupeWindow {
            return
        }
        lastEvent = (event, now)
        if !Output.writeLine(Response.event(event.rawValue)) {
            exit(0) // the agent is gone; nobody is listening
        }
    }

    /// Lines after the request go to `processes` (on the main queue, in order); EOF (or a read error) ends the
    /// process with status 0. A blocking read on a dedicated thread works for every kind of stdin (pipe,
    /// socketpair, FIFO, file); a GCD read source does not fire on a FIFO's EOF.
    func readStdin(into processes: ProcessWatches) {
        let reader = Thread {
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let n = buffer.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
                if n > 0 {
                    let chunk = Data(buffer[0..<n])
                    DispatchQueue.main.async { MainActor.assumeIsolated { processes.feed(chunk) } }
                    continue
                }
                if n < 0 && errno == EINTR { continue }
                break
            }
            DispatchQueue.main.async { exit(0) }
        }
        reader.name = "stdin-lines"
        reader.start()
    }
}

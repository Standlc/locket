import Foundation
import AppKit
import IOKit
import IOKit.pwr_mgt

/// Lock / sleep notification spike from a non-app process (no NSApplication,
/// no bundle). Three independent channels are wired so the README can say
/// which ones actually deliver:
///   1. DistributedNotificationCenter: com.apple.screenIsLocked / screenIsUnlocked
///      (plus screensaver start/stop, which often accompany a lock).
///   2. NSWorkspace.shared.notificationCenter: willSleep / didWake / screensDidSleep /
///      screensDidWake / sessionDidResignActive / sessionDidBecomeActive.
///   3. IOKit IORegisterForSystemPower: the daemon-grade sleep/wake path that
///      does not depend on AppKit at all. We acknowledge sleep immediately so
///      we never delay it.
enum Notify {
    static let selfTestName = Notification.Name("com.load-secrets.spike.selftest")

    // IOMessage.h macros (iokit_common_msg(x) = sys_iokit | sub_iokit_common | x,
    // sys_iokit = 0xE0000000) are not importable into Swift, so spell them out.
    static let kCanSystemSleep: UInt32   = 0xE000_0270
    static let kSystemWillSleep: UInt32  = 0xE000_0280
    static let kSystemWillPowerOn: UInt32 = 0xE000_0320
    static let kSystemHasPoweredOn: UInt32 = 0xE000_0300
    nonisolated(unsafe) static var start = Date()
    nonisolated(unsafe) static var rootPort: io_connect_t = 0

    static func log(_ s: String) {
        let t = String(format: "%6.2f", Date().timeIntervalSince(start))
        out("[+\(t)s] \(s)")
    }

    static func run(seconds: Double, selfTest: Bool) {
        start = Date()
        var tokens: [(NotificationCenter, NSObjectProtocol)] = []

        // 1. Distributed notifications
        let dnc = DistributedNotificationCenter.default()
        let distNames = [
            "com.apple.screenIsLocked",
            "com.apple.screenIsUnlocked",
            "com.apple.screensaver.didstart",
            "com.apple.screensaver.didstop",
            "com.apple.sessionDidMoveOffConsole",
            "com.apple.sessionDidMoveOnConsole",
        ]
        for n in distNames {
            tokens.append((dnc, dnc.addObserver(forName: Notification.Name(n), object: nil, queue: .main) { note in
                log("DISTRIBUTED  \(note.name.rawValue)")
            }))
        }
        if selfTest {
            tokens.append((dnc, dnc.addObserver(forName: selfTestName, object: nil, queue: .main) { _ in
                log("DISTRIBUTED  \(selfTestName.rawValue)  <- self-test round trip through distnoted OK")
            }))
        }

        // 2. NSWorkspace notifications
        let wnc = NSWorkspace.shared.notificationCenter
        let wsNames: [Notification.Name] = [
            NSWorkspace.willSleepNotification,
            NSWorkspace.didWakeNotification,
            NSWorkspace.screensDidSleepNotification,
            NSWorkspace.screensDidWakeNotification,
            NSWorkspace.sessionDidResignActiveNotification,
            NSWorkspace.sessionDidBecomeActiveNotification,
            NSWorkspace.willPowerOffNotification,
        ]
        for n in wsNames {
            tokens.append((wnc, wnc.addObserver(forName: n, object: nil, queue: .main) { note in
                log("NSWORKSPACE  \(note.name.rawValue)")
            }))
        }

        // 3. IOKit power notifications
        var notifyPort: IONotificationPortRef?
        var notifier: io_object_t = 0
        rootPort = IORegisterForSystemPower(nil, &notifyPort, Notify.ioCallback, &notifier)
        if rootPort == 0 || notifyPort == nil {
            log("IORegisterForSystemPower FAILED (rootPort=\(rootPort))")
        } else {
            CFRunLoopAddSource(
                CFRunLoopGetCurrent(),
                IONotificationPortGetRunLoopSource(notifyPort).takeUnretainedValue(),
                .commonModes
            )
            log("IORegisterForSystemPower ok (rootPort=\(rootPort))")
        }

        log("subscribed: \(distNames.count) distributed, \(wsNames.count) NSWorkspace, IOKit power; listening \(seconds)s (isatty stdin=\(isatty(0) == 1))")

        if selfTest {
            // Post from a *separate* process so this exercises real IPC, not
            // an in-process shortcut.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                let p = Process()
                p.executableURL = URL(fileURLWithPath: Bundle.main.executablePath ?? CommandLine.arguments[0])
                p.arguments = ["notify-post", selfTestName.rawValue]
                do {
                    try p.run()
                    log("self-test: spawned child pid \(p.processIdentifier) to post \(selfTestName.rawValue)")
                } catch {
                    log("self-test: could not spawn child: \(error)")
                }
            }
        }

        RunLoop.main.run(until: Date().addingTimeInterval(seconds))

        for (center, token) in tokens { center.removeObserver(token) }
        if rootPort != 0 {
            IODeregisterForSystemPower(&notifier)
            IOServiceClose(rootPort)
            if let notifyPort { IONotificationPortDestroy(notifyPort) }
        }
        log("done, exiting 0")
    }

    /// C-callable IOKit power callback. Must not capture context, hence static.
    static let ioCallback: IOServiceInterestCallback = { _, _, messageType, argument in
        let arg = Int(bitPattern: argument)
        switch messageType {
        case Notify.kCanSystemSleep:
            Notify.log("IOKIT        kIOMessageCanSystemSleep (allowing)")
            IOAllowPowerChange(Notify.rootPort, arg)
        case Notify.kSystemWillSleep:
            Notify.log("IOKIT        kIOMessageSystemWillSleep (allowing)")
            IOAllowPowerChange(Notify.rootPort, arg)
        case Notify.kSystemWillPowerOn:
            Notify.log("IOKIT        kIOMessageSystemWillPowerOn")
        case Notify.kSystemHasPoweredOn:
            Notify.log("IOKIT        kIOMessageSystemHasPoweredOn")
        default:
            Notify.log("IOKIT        message 0x\(String(messageType, radix: 16))")
        }
    }

    static func post(name: String) {
        DistributedNotificationCenter.default().postNotificationName(
            Notification.Name(name), object: nil, userInfo: nil, deliverImmediately: true)
        out("posted distributed notification \(name)")
    }
}

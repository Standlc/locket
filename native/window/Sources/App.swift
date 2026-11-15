import AppKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var start: (@MainActor () -> Void)?
    var willTerminate: (@MainActor () -> Void)?
    var onReopen: (@MainActor () -> Void)?
    private(set) var reopenCount = 0

    func applicationDidFinishLaunching(_ notification: Notification) { start?() }
    /// Closing the window quits the app (also done explicitly in windowWillClose: AppKit only counts windows that
    /// were on screen).
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
    /// `open -a` on the running app (LaunchServices reopen): what `secrets` runs to bring it forward.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        reopenCount += 1
        Log.event("reopen", ["hasVisibleWindows": flag, "count": reopenCount])
        onReopen?()
        return false
    }
    func applicationWillTerminate(_ notification: Notification) {
        InstanceServer.cleanup()
        willTerminate?()
    }
}

/// The programmatic main menu (no nib): App (Quit ⌘Q), Edit (⌘C ⌘V ⌘A, needed for text fields in a programmatic app),
/// Window (Minimize ⌘M, Close ⌘W).
@MainActor
enum MainMenu {
    static func build(appName: String) -> NSMenu {
        let main = NSMenu()
        func sub(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let m = NSMenu(title: title)
            items.forEach(m.addItem)
            holder.submenu = m
            main.addItem(holder)
        }
        func item(_ t: String, _ a: String, _ k: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let i = NSMenuItem(title: t, action: Selector((a)), keyEquivalent: k)
            i.keyEquivalentModifierMask = mods
            return i
        }
        sub(appName, [
            item("About \(appName)", "orderFrontStandardAboutPanel:", ""),
            .separator(),
            item("Hide \(appName)", "hide:", "h"),
            item("Hide Others", "hideOtherApplications:", "h", [.command, .option]),
            item("Show All", "unhideAllApplications:", ""),
            .separator(),
            item("Quit \(appName)", "terminate:", "q"),
        ])
        sub("Edit", [
            item("Undo", "undo:", "z"), item("Redo", "redo:", "Z", [.command, .shift]), .separator(),
            item("Cut", "cut:", "x"), item("Copy", "copy:", "c"), item("Paste", "paste:", "v"),
            item("Select All", "selectAll:", "a"),
        ])
        let window = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
        let wm = NSMenu(title: "Window")
        wm.addItem(item("Minimize", "performMiniaturize:", "m"))
        wm.addItem(item("Close", "performClose:", "w"))
        window.submenu = wm
        main.addItem(window)
        NSApp.windowsMenu = wm
        return main
    }

    static func describe(_ menu: NSMenu?) -> [[String: String]] {
        (menu?.items ?? []).flatMap { top in
            (top.submenu?.items ?? []).filter { !$0.isSeparatorItem }.map {
                ["menu": top.title, "title": $0.title, "key": $0.keyEquivalent,
                 "action": $0.action.map { NSStringFromSelector($0) } ?? ""]
            }
        }
    }
}

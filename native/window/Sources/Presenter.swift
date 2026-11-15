import AppKit

/// The native UI the bridge drives. Live: sheets on the window, a popover, NSOpenPanel. Canned (native/window/test.sh
/// only, refused for the default home): the same controllers filled with fixed input and rendered offscreen.
@MainActor
protocol Presenter: AnyObject {
    func askPassphrase(_ ask: PassphraseAsk) async -> PassphraseAnswer?
    func askNewPassphrase() async -> String?
    /// Shows the value in a popover anchored at `anchor` (CSS pixels of the web view) and returns at once; the caller
    /// zeroes `value` afterwards (the popover keeps only the displayed string, cleared when it closes).
    func reveal(name: String, value: Data, anchor: NSRect?, seconds: Int, onCopy: @escaping () -> Void)
    func closeReveal(_ why: String)
    func chooseFolder() async -> String?
    func chooseImportFile(directory: String?) async -> String?
}

@MainActor
final class LivePresenter: NSObject, Presenter, NSPopoverDelegate {
    let window: NSWindow
    let webView: NSView
    private var popover: NSPopover?
    private var revealControl: RevealCopyControl?
    private var revealTimer: DispatchWorkItem?

    init(window: NSWindow, webView: NSView) {
        self.window = window
        self.webView = webView
    }

    private func sheetWindow(_ view: NSView, first: NSView) -> NSWindow {
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: view.fittingSize), styleMask: [.titled], backing: .buffered, defer: false)
        w.contentView = view
        w.isRestorable = false
        w.sharingType = .none
        w.initialFirstResponder = first
        return w
    }

    private func end(_ sheet: NSWindow) {
        window.endSheet(sheet)
        sheet.orderOut(nil)
    }

    func askPassphrase(_ ask: PassphraseAsk) async -> PassphraseAnswer? {
        let s = PassphraseSheet(ask)
        let w = sheetWindow(s.view, first: s.field)
        return await withCheckedContinuation { cont in
            var done = false
            s.onButton = { [unowned self] approve in
                guard !done else { return }
                if approve {
                    guard let a = s.answer() else { return }
                    done = true
                    s.clear()
                    self.end(w)
                    cont.resume(returning: a)
                } else {
                    done = true
                    s.clear()
                    self.end(w)
                    cont.resume(returning: nil)
                }
            }
            window.beginSheet(w)
        }
    }

    func askNewPassphrase() async -> String? {
        let s = SetupSheet()
        let w = sheetWindow(s.view, first: s.first)
        return await withCheckedContinuation { cont in
            var done = false
            s.onButton = { [unowned self] create in
                guard !done else { return }
                if create {
                    guard let p = s.answer() else { return }
                    done = true
                    s.clear()
                    self.end(w)
                    cont.resume(returning: p)
                } else {
                    done = true
                    s.clear()
                    self.end(w)
                    cont.resume(returning: nil)
                }
            }
            window.beginSheet(w)
        }
    }

    func reveal(name: String, value: Data, anchor: NSRect?, seconds: Int, onCopy: @escaping () -> Void) {
        closeReveal("replaced")
        let (view, control) = RevealView.make(name: name, value: value) { [weak self] in
            self?.closeReveal("copy")
            onCopy()
        }
        let vc = NSViewController()
        vc.view = view
        let p = NSPopover()
        p.contentViewController = vc
        p.behavior = .transient                      // closes on any click outside
        p.delegate = self
        var r = anchor ?? NSRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1)
        if !webView.isFlipped { r.origin.y = webView.bounds.height - r.origin.y - r.height }
        p.show(relativeTo: r, of: webView, preferredEdge: .maxY)
        popover = p
        revealControl = control
        p.contentViewController?.view.window?.makeFirstResponder(control)
        let item = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.closeReveal("timeout") } }
        revealTimer = item
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds), execute: item)
    }

    func closeReveal(_ why: String) {
        revealTimer?.cancel()
        revealTimer = nil
        revealControl?.clear()
        revealControl = nil
        if let p = popover {
            popover = nil
            p.close()
            Log.event("reveal_closed", ["why": why])
        }
    }

    nonisolated func popoverDidClose(_ notification: Notification) {
        MainActor.assumeIsolated {
            revealControl?.clear()
            revealControl = nil
            popover = nil
        }
    }

    func chooseFolder() async -> String? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.message = "Choose the repository or folder of the project"
        panel.prompt = "Choose"
        let resp = await panel.beginSheetModal(for: window)
        return resp == .OK ? panel.url?.path : nil
    }

    func chooseImportFile(directory: String?) async -> String? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.showsHiddenFiles = true
        panel.message = "Choose a .env file to import"
        panel.prompt = "Import"
        if let directory { panel.directoryURL = URL(fileURLWithPath: directory, isDirectory: true) }
        let resp = await panel.beginSheetModal(for: window)
        return resp == .OK ? panel.url?.path : nil
    }
}

/// Test presenter: fixed answers, every native view rendered offscreen (light and dark) into the snapshot directory.
@MainActor
final class CannedPresenter: Presenter {
    var snapshots: String?
    /// Successive passphrase answers (the last one repeats); nil entries cancel. Setting it starts over.
    var passphrases: [String?] = ["correct horse battery staple (test)"] { didSet { passphraseIndex = 0 } }
    /// The duration item picked when the sheet offers durations, and the custom amount.
    var duration = "15 minutes"
    var customAmount = "90"
    var newPassphrase: String? = "correct horse battery staple (test)"
    var folder: String? = "/tmp"
    var importFile: String?
    var beforeImportChoice: (() -> Void)?
    private(set) var importDirectories: [String?] = []
    private(set) var calls: [String] = []
    private(set) var asks: [PassphraseAsk] = []
    private(set) var revealed: [String] = []
    private(set) var revealControl: RevealCopyControl?
    private(set) var revealAccessible = false
    private(set) var grantItems: [String] = []
    private var passphraseIndex = 0

    private func snap(_ view: NSView, _ name: String) {
        guard let dir = snapshots else { return }
        _ = try? UI.render(view, to: "\(dir)/\(name)-light.png", appearance: .aqua)
        _ = try? UI.render(view, to: "\(dir)/\(name)-dark.png", appearance: .darkAqua)
        view.appearance = nil
    }

    func askPassphrase(_ ask: PassphraseAsk) async -> PassphraseAnswer? {
        calls.append("passphrase")
        asks.append(ask)
        let s = PassphraseSheet(ask)
        grantItems = s.durations.itemTitles
        let answer = passphrases[min(passphraseIndex, passphrases.count - 1)]
        passphraseIndex += 1
        guard let answer else { return nil }
        s.field.stringValue = answer
        if ask.canGrant {
            s.durations.selectItem(withTitle: duration)
            if duration == "Custom…" {
                s.customAmount.stringValue = customAmount
                s.customRow.isHidden = false
            }
        }
        snap(s.view, ask.wrong ? "native-passphrase-sheet-retry" : (ask.canGrant ? "native-passphrase-sheet" : "native-passphrase-sheet-once"))
        let a = s.answer()
        s.clear()
        return a
    }

    func askNewPassphrase() async -> String? {
        calls.append("setup")
        let s = SetupSheet()
        guard let p = newPassphrase else { return nil }
        s.first.stringValue = p
        s.second.stringValue = p
        snap(s.view, "native-setup-sheet")
        let a = s.answer()
        s.clear()
        return a
    }

    func reveal(name: String, value: Data, anchor: NSRect?, seconds: Int, onCopy: @escaping () -> Void) {
        closeReveal("replaced")
        calls.append("reveal")
        revealed.append(name)
        let (view, control) = RevealView.make(name: name, value: value) { [weak self] in
            self?.closeReveal("copy")
            onCopy()
        }
        revealControl = control
        revealAccessible = (control.accessibilityValue() as? String) == control.field.stringValue
        snap(view, "native-reveal-popover")
        let entered = NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
                                             windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)!
        control.mouseEntered(with: entered)
        snap(view, "native-reveal-popover-hover")
        control.mouseExited(with: entered)
        control.field.stringValue = ""
        control.setAccessibilityValue("")
    }

    func closeReveal(_ why: String) { revealControl?.clear(); revealControl = nil }

    func chooseFolder() async -> String? {
        calls.append("folder")
        return folder
    }

    func chooseImportFile(directory: String?) async -> String? {
        calls.append("import_file")
        importDirectories.append(directory)
        beforeImportChoice?()
        return importFile
    }
}

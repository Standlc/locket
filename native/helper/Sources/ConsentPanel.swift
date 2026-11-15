import AppKit

/// The panel window. Every keyboard and mouse event is dropped until `acceptsInputAfter` (the input guard), so a
/// Return or a click already on its way, typed into the terminal or aimed at another window, cannot approve, tick,
/// untick or change the duration. An auto-repeated Return or Enter is always dropped: a key held down since before
/// the panel appeared must not approve once the guard has passed. Escape means Deny wherever the focus is (a text
/// field would otherwise turn it into completion).
@MainActor
final class GuardedPanel: NSPanel {
    var acceptsInputAfter = Date.distantFuture
    var onEscape: (() -> Void)?

    var inputAllowed: Bool { Date() >= acceptsInputAfter }

    private static let guarded: Set<NSEvent.EventType> = [
        .keyDown, .keyUp, .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp,
        .otherMouseDown, .otherMouseUp, .scrollWheel,
    ]

    /// Return (36) and keypad Enter (76), auto-repeated.
    private static func isRepeatedReturn(_ event: NSEvent) -> Bool {
        event.type == .keyDown && event.isARepeat && (event.keyCode == 36 || event.keyCode == 76)
    }

    override func sendEvent(_ event: NSEvent) {
        if GuardedPanel.guarded.contains(event.type) && !inputAllowed { return }
        if GuardedPanel.isRepeatedReturn(event) { return }
        if event.type == .keyDown && event.keyCode == 53 /* Escape */ {
            onEscape?()
            return
        }
        super.sendEvent(event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if !inputAllowed || GuardedPanel.isRepeatedReturn(event) { return true }   // swallowed
        return super.performKeyEquivalent(with: event)
    }
}

/// The live panel shown by `se-agree` before the system sheet: floating, centred, activated, Return = Approve /
/// Allow (when enabled), Escape = Deny, the close button = Deny. Input is ignored for 0.35 s after it appears.
@MainActor
final class ConsentPanel: NSObject, NSWindowDelegate {
    static let inputGuard: TimeInterval = 0.35

    private let model: PanelModel
    private var form: PanelForm?
    private var window: GuardedPanel?
    private var onDecision: ((PanelForm.Outcome) -> Void)?

    init(model: PanelModel) {
        self.model = model
    }

    func show(onDecision: @escaping (PanelForm.Outcome) -> Void) {
        self.onDecision = onDecision
        let form = PanelForm(model: model, state: model.initialState())
        self.form = form
        let panel = GuardedPanel(
            contentRect: NSRect(origin: .zero, size: form.view.fittingSize),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        form.onOutcome = { [weak self] outcome in self?.decide(outcome) }
        form.acceptsInput = { [weak panel] in panel?.inputAllowed ?? false }
        panel.onEscape = { [weak self] in self?.decide(.deny) }
        panel.title = "load-secrets"
        panel.isReleasedWhenClosed = false
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.contentView = form.view
        panel.setContentSize(form.view.fittingSize)
        panel.delegate = self
        panel.defaultButtonCell = form.approveButton.cell as? NSButtonCell
        window = panel

        panel.center()
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.orderFrontRegardless()
        panel.acceptsInputAfter = Date().addingTimeInterval(ConsentPanel.inputGuard)
    }

    /// Closes the panel without reporting a decision (timeout, SIGTERM).
    func dismiss() {
        onDecision = nil
        window?.delegate = nil
        window?.orderOut(nil)
        window?.close()
        window = nil
        form = nil
    }

    func windowWillClose(_ notification: Notification) {
        // Title-bar close button: same as Deny.
        decide(.deny)
    }

    private func decide(_ outcome: PanelForm.Outcome) {
        guard let callback = onDecision else { return }
        dismiss()
        callback(outcome)
    }
}

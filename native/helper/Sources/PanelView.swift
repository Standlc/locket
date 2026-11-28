import AppKit

/// A rounded rectangle filled with a (dynamic) colour, resolved at draw time so it follows light / dark appearance.
final class RoundedBox: NSView {
    private let fill: NSColor
    private let radius: CGFloat
    private let drawsBorder: Bool

    init(fill: NSColor, radius: CGFloat, drawsBorder: Bool = true) {
        self.fill = fill
        self.radius = radius
        self.drawsBorder = drawsBorder
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func draw(_ dirtyRect: NSRect) {
        fill.setFill()
        let rect = drawsBorder ? bounds.insetBy(dx: 0.5, dy: 0.5) : bounds
        let shape = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        shape.fill()
        guard drawsBorder else { return }
        NSColor.separatorColor.setStroke()
        shape.lineWidth = 1
        shape.stroke()
    }
}

/// Root view that paints the window background itself, so an offscreen snapshot looks like the panel on screen.
final class PanelRootView: NSView {
    override func draw(_ dirtyRect: NSRect) {
        NSColor.windowBackgroundColor.setFill()
        bounds.fill()
    }
}

/// Top-down document view for the checkbox list.
final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// The content of either panel (ARCHITECTURE §12.3) and its controls. Built once from the model and an initial state;
/// the live panel (ConsentPanel) and `panel-snapshot` use the same form, so what is reviewed is what is shown. The
/// controls only change `state`; the Approve / Allow button is enabled exactly when `model.decision(state)` is not nil
/// and sends that decision.
@MainActor
final class PanelForm: NSObject, NSTextFieldDelegate {
    enum Outcome {
        case approve(JSONValue)
        case deny
    }

    static let width: CGFloat = 500
    private static let runBoxRadius: CGFloat = 12
    static let margin: CGFloat = 20
    static let buttonSpacing: CGFloat = 8
    static let minButtonWidth: CGFloat = 76
    static var contentWidth: CGFloat { width - 2 * margin }
    /// Warning text needs more contrast than systemOrange on a light panel. Resolve the colour at draw time so
    /// the same form also stays readable in dark appearance and in offscreen snapshots of either appearance.
    static let warningTextColor = NSColor(name: NSColor.Name("LoadSecretsWarningText")) { appearance in
        if appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua {
            return NSColor(srgbRed: 1, green: 0.75, blue: 0.45, alpha: 1)
        }
        return NSColor(srgbRed: 0.55, green: 0.28, blue: 0.02, alpha: 1)
    }

    let model: PanelModel
    private(set) var state: PanelState
    private(set) var view: NSView = NSView()
    private(set) var approveButton = NSButton()
    private(set) var denyButton = NSButton()
    private var durationPopup: NSPopUpButton?
    private var customField: NSTextField?
    private var unitPopup: NSPopUpButton?
    private var checkboxes: [NSButton] = []

    /// Set by the live panel: what a decision does.
    var onOutcome: ((Outcome) -> Void)?
    /// Set by the live panel: false during the input guard (controls then snap back to `state`).
    var acceptsInput: () -> Bool = { true }

    init(model: PanelModel, state: PanelState) {
        self.model = model
        self.state = state
        super.init()
        view = build()
        refresh()
    }

    // MARK: building

    private func build() -> NSView {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 5
        stack.translatesAutoresizingMaskIntoConstraints = false

        func add(_ v: NSView, after spacing: CGFloat? = nil) {
            stack.addArrangedSubview(v)
            v.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
            if let spacing { stack.setCustomSpacing(spacing, after: v) }
        }

        let w = PanelForm.contentWidth
        switch model {
        case .approval(let a):
            let isRun = a.op == "run"
            let sectionGap: CGFloat = 16
            let labelGap: CGFloat = 8
            add(Self.heading(a.title, symbol: "lock.shield", width: w, fontSize: isRun ? 16 : 15), after: isRun ? sectionGap : 12)
            if let place = a.placeLine {
                add(Self.label(place, font: .systemFont(ofSize: isRun ? 12 : 13, weight: .semibold), color: .labelColor), after: isRun ? labelGap : 10)
            }
            if isRun && !a.names.isEmpty {
                add(Self.requestedSecrets(a.names, width: w), after: sectionGap)
            } else if let names = a.namesLine {
                add(Self.wrapping(names, font: .monospacedSystemFont(ofSize: 12, weight: .regular), color: .labelColor, width: w, lines: 6), after: 4)
            }
            if let missing = a.missingLine {
                add(Self.wrapping(missing, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, width: w, lines: 3), after: 4)
            }
            stack.setCustomSpacing(isRun ? sectionGap : 10, after: stack.arrangedSubviews.last!)
            if !isRun, let command = a.commandLine { add(Self.commandBox(command, width: w, fontSize: 13), after: 6) }
            if let cwd = a.cwdLine {
                let l = Self.label(cwd, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
                l.lineBreakMode = .byTruncatingMiddle
                add(l, after: isRun ? (a.commandLine == nil ? sectionGap : labelGap) : 10)
            }
            if isRun, let command = a.commandLine { add(Self.commandBox(command, width: w, fontSize: 12, radius: Self.runBoxRadius), after: sectionGap) }
            if let detail = a.detail {
                add(Self.wrapping(detail, font: .systemFont(ofSize: 12, weight: .medium), color: .secondaryLabelColor, width: w, lines: 3), after: isRun ? sectionGap : 10)
            }
            if let chain = a.chainLine {
                add(Self.separator(), after: 12)
                add(Self.chainLabel(chain, width: w), after: isRun ? sectionGap : 8)
            }
            if let unverified = a.unverifiedLine {
                add(Self.wrapping(unverified, font: .systemFont(ofSize: 12, weight: .medium), color: Self.warningTextColor, width: w, lines: 4), after: isRun ? labelGap : 6)
            }
            if let agent = a.agentLine {
                add(Self.wrapping(agent, font: .systemFont(ofSize: 12, weight: .medium), color: Self.warningTextColor, width: w, lines: 3), after: 6)
            }
            stack.setCustomSpacing(16, after: stack.arrangedSubviews.last!)
            if !a.durations.isEmpty {
                add(durationRow(titles: a.durations.map { ($0.title, $0.rawValue) }, selected: state.approval.rawValue), after: 14)
            }
            if !isRun { add(Self.separator(), after: 16) }
            add(buttonRow(approveTitle: "Approve"))
            if isRun {
                for button in [denyButton, approveButton] { button.font = .systemFont(ofSize: 12, weight: .medium) }
            }

        case .token(let t):
            add(Self.heading(t.title, symbol: "key.horizontal", width: w), after: 12)
            if let none = t.noAgentLine {
                add(Self.wrapping(none, font: .systemFont(ofSize: 12, weight: .medium), color: Self.warningTextColor, width: w, lines: 2), after: 4)
            }
            if let label = t.labelLine {
                add(Self.wrapping(label, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, width: w, lines: 3), after: 4)
            }
            stack.setCustomSpacing(8, after: stack.arrangedSubviews.last!)
            add(Self.chainLabel(t.chainLine, width: w), after: 8)
            add(Self.wrapping(t.boundLine, font: .systemFont(ofSize: 12), color: .labelColor, width: w, lines: 3), after: 2)
            if let path = t.rootPath {
                let l = Self.label(path, font: .monospacedSystemFont(ofSize: 11, weight: .regular), color: .secondaryLabelColor)
                l.lineBreakMode = .byTruncatingMiddle
                add(l)
            }
            stack.setCustomSpacing(12, after: stack.arrangedSubviews.last!)
            add(Self.separator(), after: 14)
            add(Self.label(t.placeLine, font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor), after: 2)
            if let cwd = t.cwdLine {
                let l = Self.label(cwd, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
                l.lineBreakMode = .byTruncatingMiddle
                add(l)
            }
            stack.setCustomSpacing(10, after: stack.arrangedSubviews.last!)
            add(checkboxList(t.names), after: 14)
            add(durationRow(titles: TokenDurationOption.allCases.map { ($0.title, $0.rawValue) }, selected: state.token.rawValue), after: 12)
            add(Self.wrapping(TokenModel.footer, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, width: w, lines: 3), after: 14)
            add(Self.separator(), after: 16)
            add(buttonRow(approveTitle: "Allow"))
        }

        let root = PanelRootView()
        root.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(stack)
        let m = PanelForm.margin
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: m),
            stack.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -m),
            stack.topAnchor.constraint(equalTo: root.topAnchor, constant: m),
            stack.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -m),
            root.widthAnchor.constraint(equalToConstant: PanelForm.width),
        ])
        return root
    }

    /// `Duration: [pop-up]`, and for Custom… a number field and a unit pop-up on the same row.
    private func durationRow(titles: [(String, String)], selected: String) -> NSView {
        let caption = Self.label("Duration:", font: .systemFont(ofSize: 12, weight: .semibold), color: .labelColor)
        caption.setContentCompressionResistancePriority(.required, for: .horizontal)
        let popup = NSPopUpButton(frame: .zero, pullsDown: false)
        popup.translatesAutoresizingMaskIntoConstraints = false
        for (title, raw) in titles {
            popup.addItem(withTitle: title)
            popup.lastItem?.representedObject = raw
        }
        if let i = titles.firstIndex(where: { $0.1 == selected }) { popup.selectItem(at: i) }
        popup.target = self
        popup.action = #selector(durationChanged(_:))
        popup.setAccessibilityLabel("Duration")
        durationPopup = popup

        let field = NSTextField(string: state.customValue)
        field.translatesAutoresizingMaskIntoConstraints = false
        field.alignment = .right
        field.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
        field.delegate = self
        field.widthAnchor.constraint(equalToConstant: 64).isActive = true
        let range = model.maxMinutes == PanelLimits.tokenMaxMinutes ? "1 minute to 30 days" : "1 minute to 12 hours"
        field.toolTip = range
        field.setAccessibilityLabel("Custom duration, \(range)")
        customField = field

        let units = NSPopUpButton(frame: .zero, pullsDown: false)
        units.translatesAutoresizingMaskIntoConstraints = false
        for unit in model.customUnits {
            units.addItem(withTitle: unit.rawValue)
            units.lastItem?.representedObject = unit.rawValue
        }
        if let i = model.customUnits.firstIndex(of: state.customUnit) { units.selectItem(at: i) }
        units.target = self
        units.action = #selector(unitChanged(_:))
        units.setAccessibilityLabel("Duration unit")
        unitPopup = units

        let row = NSStackView(views: [caption, popup, field, units])
        row.orientation = .horizontal
        row.alignment = .firstBaseline
        row.spacing = 8
        row.translatesAutoresizingMaskIntoConstraints = false
        let spacer = NSView()
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        row.addArrangedSubview(spacer)
        return row
    }

    /// One checkbox per requested name, all ticked; a scrolling list beyond `visibleCheckboxes`.
    private func checkboxList(_ names: [String]) -> NSView {
        let list = NSStackView()
        list.orientation = .vertical
        list.alignment = .leading
        list.spacing = 5
        list.translatesAutoresizingMaskIntoConstraints = false
        for (i, name) in names.enumerated() {
            let box = NSButton(checkboxWithTitle: name, target: self, action: #selector(checkboxToggled(_:)))
            box.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
            box.tag = i
            box.state = state.ticked.indices.contains(i) && state.ticked[i] ? .on : .off
            box.translatesAutoresizingMaskIntoConstraints = false
            box.lineBreakMode = .byTruncatingTail
            list.addArrangedSubview(box)
            checkboxes.append(box)
        }
        guard names.count > PanelLimits.visibleCheckboxes else { return list }

        let rowHeight = (checkboxes.first?.fittingSize.height ?? 18) + list.spacing
        let doc = FlippedView()
        doc.translatesAutoresizingMaskIntoConstraints = false
        doc.addSubview(list)
        let scroll = NSScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = false
        scroll.borderType = .bezelBorder
        scroll.drawsBackground = false
        scroll.documentView = doc
        let clip = scroll.contentView
        NSLayoutConstraint.activate([
            list.leadingAnchor.constraint(equalTo: doc.leadingAnchor, constant: 6),
            list.trailingAnchor.constraint(lessThanOrEqualTo: doc.trailingAnchor, constant: -6),
            list.topAnchor.constraint(equalTo: doc.topAnchor, constant: 4),
            list.bottomAnchor.constraint(equalTo: doc.bottomAnchor, constant: -4),
            doc.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            doc.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
            doc.topAnchor.constraint(equalTo: clip.topAnchor),
            scroll.heightAnchor.constraint(equalToConstant: rowHeight * CGFloat(PanelLimits.visibleCheckboxes) + 8),
        ])
        return scroll
    }

    /// Deny (Escape) and the default button (Return), right-aligned, macOS order.
    private func buttonRow(approveTitle: String) -> NSView {
        let deny = NSButton(title: "Deny", target: self, action: #selector(denyPressed(_:)))
        deny.keyEquivalent = "\u{1b}"
        let approve = NSButton(title: approveTitle, target: self, action: #selector(approvePressed(_:)))
        approve.keyEquivalent = "\r"
        for b in [deny, approve] {
            b.bezelStyle = .push
            b.controlSize = .regular
            b.translatesAutoresizingMaskIntoConstraints = false
            b.widthAnchor.constraint(greaterThanOrEqualToConstant: PanelForm.minButtonWidth).isActive = true
        }
        denyButton = deny
        approveButton = approve
        let row = NSStackView()
        row.orientation = .horizontal
        row.spacing = PanelForm.buttonSpacing
        row.setViews([deny, approve], in: .trailing)
        row.translatesAutoresizingMaskIntoConstraints = false
        return row
    }

    // MARK: state

    /// Shows the controls for `state`: Custom…'s field and unit only while Custom… is selected; the default button
    /// enabled exactly when there is a decision.
    func refresh() {
        let custom = model.isCustom(state)
        customField?.isHidden = !custom
        unitPopup?.isHidden = !custom
        approveButton.isEnabled = model.decision(state) != nil
    }

    /// What the default button sends now (nil while disabled).
    var decision: JSONValue? { model.decision(state) }

    /// Puts every control back to `state` (an input that arrived during the guard).
    private func revertControls() {
        if let popup = durationPopup {
            let raw: String
            switch model {
            case .approval: raw = state.approval.rawValue
            case .token: raw = state.token.rawValue
            }
            if let i = popup.itemArray.firstIndex(where: { ($0.representedObject as? String) == raw }) { popup.selectItem(at: i) }
        }
        if let units = unitPopup, let i = model.customUnits.firstIndex(of: state.customUnit) { units.selectItem(at: i) }
        if let field = customField, field.stringValue != state.customValue { field.stringValue = state.customValue }
        for (i, box) in checkboxes.enumerated() { box.state = state.ticked[i] ? .on : .off }
    }

    @objc private func durationChanged(_ sender: NSPopUpButton) {
        guard acceptsInput() else { revertControls(); return }
        guard let raw = sender.selectedItem?.representedObject as? String else { return }
        switch model {
        case .approval:
            if let d = ApprovalDuration(rawValue: raw) { state.approval = d }
        case .token:
            if let d = TokenDurationOption(rawValue: raw) { state.token = d }
        }
        refresh()
        if model.isCustom(state), let field = customField {
            sender.window?.makeFirstResponder(field)
        }
    }

    @objc private func unitChanged(_ sender: NSPopUpButton) {
        guard acceptsInput() else { revertControls(); return }
        guard let raw = sender.selectedItem?.representedObject as? String, let unit = CustomUnit(rawValue: raw) else { return }
        state.customUnit = unit
        refresh()
    }

    @objc private func checkboxToggled(_ sender: NSButton) {
        guard acceptsInput() else { revertControls(); return }
        guard state.ticked.indices.contains(sender.tag) else { return }
        state.ticked[sender.tag] = sender.state == .on
        refresh()
    }

    func controlTextDidChange(_ obj: Notification) {
        guard let field = customField else { return }
        guard acceptsInput() else { revertControls(); return }
        state.customValue = field.stringValue
        refresh()
    }

    @objc private func approvePressed(_ sender: NSButton) {
        guard acceptsInput(), let d = model.decision(state) else { return }
        onOutcome?(.approve(d))
    }

    @objc private func denyPressed(_ sender: NSButton) {
        guard acceptsInput() else { return }
        onOutcome?(.deny)
    }

    // MARK: pieces

    /// A quiet visual anchor; the full request title remains the accessible heading.
    static func heading(_ text: String, symbol: String, width: CGFloat, fontSize: CGFloat = 15) -> NSView {
        let icon = NSImageView(image: NSImage(systemSymbolName: symbol, accessibilityDescription: nil) ?? NSImage())
        icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 19, weight: .regular)
        icon.contentTintColor = .secondaryLabelColor
        icon.setAccessibilityElement(false)
        icon.translatesAutoresizingMaskIntoConstraints = false
        let title = wrapping(text, font: .systemFont(ofSize: fontSize, weight: .semibold), color: .labelColor,
                             width: width - 34, lines: 3)
        let row = NSStackView(views: [icon, title])
        row.orientation = .horizontal
        row.alignment = .top
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 24),
            icon.heightAnchor.constraint(equalToConstant: 24),
            title.widthAnchor.constraint(equalToConstant: width - 34),
        ])
        return row
    }

    static func separator() -> NSView {
        let line = NSBox()
        line.boxType = .separator
        line.translatesAutoresizingMaskIntoConstraints = false
        return line
    }

    static func label(_ text: String, font: NSFont, color: NSColor) -> NSTextField {
        let l = NSTextField(labelWithString: text)
        l.font = font
        l.textColor = color
        l.lineBreakMode = .byTruncatingTail
        l.translatesAutoresizingMaskIntoConstraints = false
        l.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return l
    }

    static func wrapping(_ text: String, font: NSFont, color: NSColor, width: CGFloat, lines: Int,
                         breakMode: NSLineBreakMode = .byWordWrapping) -> NSTextField {
        let l = NSTextField(wrappingLabelWithString: text)
        l.font = font
        l.textColor = color
        l.isSelectable = false
        l.maximumNumberOfLines = lines
        l.lineBreakMode = breakMode
        l.cell?.truncatesLastVisibleLine = true
        l.preferredMaxLayoutWidth = width
        l.translatesAutoresizingMaskIntoConstraints = false
        l.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return l
    }

    /// The chain line: `secrets ← zsh ← claude (4242) ← zsh ← iTerm2`, secondary colour.
    static func chainLabel(_ text: String, width: CGFloat) -> NSTextField {
        wrapping(text, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, width: width, lines: 3)
    }

    private static func requestedSecrets(_ names: [String], width: CGFloat) -> NSView {
        let box = RoundedBox(fill: .controlBackgroundColor, radius: runBoxRadius, drawsBorder: false)
        let rows = NSStackView()
        rows.orientation = .vertical
        rows.alignment = .width
        rows.spacing = 6
        rows.translatesAutoresizingMaskIntoConstraints = false
        var visible = Array(names.prefix(PanelLimits.shownNames))
        if names.count > visible.count { visible.append("and \(names.count - visible.count) more") }
        for (i, name) in visible.enumerated() {
            if i > 0 { rows.addArrangedSubview(separator()) }
            rows.addArrangedSubview(wrapping(name, font: .monospacedSystemFont(ofSize: 12, weight: .medium),
                                             color: .labelColor, width: width - 24, lines: 2, breakMode: .byCharWrapping))
        }
        box.addSubview(rows)
        NSLayoutConstraint.activate([
            rows.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 12),
            rows.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -12),
            rows.topAnchor.constraint(equalTo: box.topAnchor, constant: 8),
            rows.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -8),
        ])
        return box
    }

    /// The command, monospaced, in a subtle box.
    static func commandBox(_ text: String, width: CGFloat, fontSize: CGFloat, radius: CGFloat = 6) -> NSView {
        let box = RoundedBox(fill: .controlBackgroundColor, radius: radius)
        let command = wrapping(text, font: .monospacedSystemFont(ofSize: fontSize, weight: .regular), color: .labelColor,
                               width: width - 24, lines: 4, breakMode: .byCharWrapping)
        box.addSubview(command)
        NSLayoutConstraint.activate([
            command.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 12),
            command.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -12),
            command.topAnchor.constraint(equalTo: box.topAnchor, constant: 10),
            command.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -10),
        ])
        return box
    }
}

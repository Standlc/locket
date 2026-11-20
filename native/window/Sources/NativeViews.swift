import AppKit

/// Native passphrase/setup sheets. New secret values use the page's standard
/// password input. Controllers build and read their views; the live presenter shows them, and the test presenter
/// fills and renders them offscreen.
@MainActor
enum UI {
    static let contentWidth: CGFloat = 352
    static let errorTextColor = NSColor(name: NSColor.Name("LoadSecretsErrorText")) { appearance in
        if appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua {
            return NSColor(srgbRed: 1, green: 0.42, blue: 0.42, alpha: 1)
        }
        return NSColor(srgbRed: 0.72, green: 0.11, blue: 0.11, alpha: 1)
    }

    static func label(_ text: String, bold: Bool = false, mono: Bool = false, secondary: Bool = false, size: CGFloat = 12) -> NSTextField {
        let f = NSTextField(wrappingLabelWithString: text)
        f.font = mono ? .monospacedSystemFont(ofSize: size, weight: bold ? .semibold : .regular)
            : .systemFont(ofSize: size, weight: bold ? .medium : .regular)
        if secondary { f.textColor = .secondaryLabelColor }
        f.isSelectable = false                 // nothing for Services / Look Up / drag to pick up
        f.preferredMaxLayoutWidth = contentWidth
        return f
    }

    static func stack(_ views: [NSView], spacing: CGFloat = 10, insets: CGFloat = 20, orientation: NSUserInterfaceLayoutOrientation = .vertical) -> NSStackView {
        let s = NSStackView(views: views)
        s.orientation = orientation
        s.alignment = orientation == .vertical ? .leading : .centerY
        s.spacing = spacing
        s.edgeInsets = NSEdgeInsets(top: insets, left: insets, bottom: insets, right: insets)
        return s
    }

    /// A consistent, readable sheet width also keeps long project and secret names from stretching the window.
    static func sheet(_ rows: [NSView]) -> NSStackView {
        let s = stack(rows, spacing: 14, insets: 20)
        s.translatesAutoresizingMaskIntoConstraints = false
        s.widthAnchor.constraint(equalToConstant: contentWidth + 40).isActive = true
        for row in rows {
            row.translatesAutoresizingMaskIntoConstraints = false
            row.widthAnchor.constraint(equalToConstant: contentWidth).isActive = true
        }
        return s
    }

    static func heading(_ title: String, subtitle: String? = nil) -> NSStackView {
        let name = label(title, size: 15)
        name.font = .systemFont(ofSize: 15, weight: .semibold)
        var rows: [NSView] = [name]
        if let subtitle {
            let detail = label(subtitle, secondary: true)
            detail.widthAnchor.constraint(equalToConstant: contentWidth).isActive = true
            rows.append(detail)
        }
        let copy = stack(rows, spacing: 4, insets: 0)
        copy.translatesAutoresizingMaskIntoConstraints = false
        copy.widthAnchor.constraint(equalToConstant: contentWidth).isActive = true
        name.widthAnchor.constraint(equalToConstant: contentWidth).isActive = true
        return copy
    }

    static func field(_ title: String, control: NSView, hint: String? = nil) -> NSStackView {
        control.setAccessibilityLabel(title)
        var rows: [NSView] = [label(title, bold: true), control]
        if let hint { rows.append(label(hint, secondary: true, size: 11)) }
        return stack(rows, spacing: 6, insets: 0)
    }

    static func separator() -> NSBox {
        let line = NSBox()
        line.boxType = .separator
        return line
    }

    static func button(_ title: String, _ target: AnyObject, _ action: Selector, key: String = "") -> NSButton {
        let b = NSButton(title: title, target: target, action: action)
        b.bezelStyle = .rounded
        b.controlSize = .small
        b.font = .systemFont(ofSize: 12)
        b.translatesAutoresizingMaskIntoConstraints = false
        b.heightAnchor.constraint(equalToConstant: 24).isActive = true
        b.keyEquivalent = key
        return b
    }

    static func buttonRow(_ buttons: [NSView], leading: [NSView] = []) -> NSStackView {
        let spacer = NSView()
        spacer.setContentHuggingPriority(.init(1), for: .horizontal)
        let row = NSStackView(views: leading + [spacer] + buttons)
        row.orientation = .horizontal
        row.spacing = 8
        return row
    }

    static func secureField(_ placeholder: String) -> NSSecureTextField {
        let f = NSSecureTextField(string: "")
        f.placeholderString = placeholder
        f.contentType = nil                   // no AutoFill heuristics (MANUAL M15 records what the system still offers)
        f.bezelStyle = .roundedBezel
        f.controlSize = .regular
        f.font = .systemFont(ofSize: 12)
        f.translatesAutoresizingMaskIntoConstraints = false
        f.widthAnchor.constraint(equalToConstant: contentWidth).isActive = true
        f.heightAnchor.constraint(greaterThanOrEqualToConstant: 24).isActive = true
        return f
    }

    /// Offscreen rendering (as the helper's panel-snapshot): cacheDisplay into a bitmap, no window on screen.
    @discardableResult
    static func render(_ view: NSView, to path: String, appearance name: NSAppearance.Name = .aqua, scale: CGFloat = 2) throws -> (Int, Int) {
        guard let appearance = NSAppearance(named: name) else { throw SocketError(op: "appearance", code: EINVAL) }
        view.appearance = appearance
        view.layoutSubtreeIfNeeded()
        let size = view.fittingSize
        view.frame = NSRect(origin: .zero, size: size)
        view.layoutSubtreeIfNeeded()
        let w = Int((size.width * scale).rounded()), h = Int((size.height * scale).rounded())
        guard w > 0, h > 0, let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8,
                                                       samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                                       bytesPerRow: 0, bitsPerPixel: 0)
        else { throw SocketError(op: "bitmap", code: ENOMEM) }
        rep.size = size
        appearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
            NSColor.windowBackgroundColor.setFill()
            NSRect(origin: .zero, size: size).fill()
            NSGraphicsContext.restoreGraphicsState()
            view.cacheDisplay(in: view.bounds, to: rep)
        }
        guard let png = rep.representation(using: .png, properties: [:]) else { throw SocketError(op: "png", code: EIO) }
        try png.write(to: URL(fileURLWithPath: path), options: .atomic)
        return (w, h)
    }
}

// MARK: Passphrase sheet

/// What the approval loop shows when the agent answers needs_unlock (no Touch ID path).
struct PassphraseAsk {
    var title: String
    var lines: [String]
    var canGrant: Bool
    /// "Remember for api [prod] (writes)"
    var grantLabel: String
    var untilLock: Bool
    var maxMinutes: Int
    var attemptsLeft: Int
    var wrong: Bool
}

enum GrantPick: Sendable, Equatable {
    case minutes(Int)
    case untilLock
}

struct PassphraseAnswer: Sendable {
    var passphrase: String
    /// The GrantChoice when it is not once.
    var grant: GrantPick?

    var grantJSON: [String: Any]? {
        switch grant {
        case .minutes(let m): return ["type": "minutes", "minutes": m]
        case .untilLock: return ["type": "until-lock"]
        case nil: return nil
        }
    }
}

@MainActor
final class PassphraseSheet: NSObject {
    static let presets: [(String, Int)] = [("15 minutes", 15), ("1 hour", 60), ("4 hours", 240)]
    let ask: PassphraseAsk
    let field = UI.secureField("Vault passphrase")
    let durations = NSPopUpButton(frame: .zero, pullsDown: false)
    let customAmount = NSTextField(string: "30")
    let customUnit = NSPopUpButton(frame: .zero, pullsDown: false)
    let customRow: NSStackView
    let problem = UI.label("", secondary: true)
    private(set) var view: NSView!
    var onButton: ((_ approve: Bool) -> Void)?

    init(_ ask: PassphraseAsk) {
        self.ask = ask
        customAmount.translatesAutoresizingMaskIntoConstraints = false
        customAmount.widthAnchor.constraint(equalToConstant: 60).isActive = true
        customUnit.addItems(withTitles: ["minutes", "hours"])
        customRow = UI.stack([customAmount, customUnit, UI.label("at most \(ask.maxMinutes / 60) hours", secondary: true)],
                             spacing: 6, insets: 0, orientation: .horizontal)
        super.init()
        var items = ["Once"] + Self.presets.map(\.0)
        if ask.untilLock { items.append("Until the screen locks") }
        items.append("Custom…")
        durations.addItems(withTitles: items)
        durations.target = self
        durations.action = #selector(durationChanged)
        customRow.isHidden = true
        problem.textColor = UI.errorTextColor
        problem.isHidden = !ask.wrong
        if ask.wrong { problem.stringValue = "Wrong passphrase. \(ask.attemptsLeft) attempt\(ask.attemptsLeft == 1 ? "" : "s") left." }

        var rows: [NSView] = [UI.heading("Approve with your passphrase", subtitle: ask.title)]
        rows += ask.lines.map { UI.label($0, secondary: true) }
        rows.append(UI.field("Vault passphrase", control: field, hint: "Touch ID is unavailable. Use your vault passphrase to continue."))
        if ask.canGrant {
            rows.append(UI.field(ask.grantLabel, control: durations))
            rows.append(customRow)
        }
        rows.append(problem)
        rows.append(UI.separator())
        rows.append(UI.buttonRow([UI.button("Cancel", self, #selector(cancel), key: "\u{1b}"), UI.button("Approve", self, #selector(approve), key: "\r")]))
        view = UI.sheet(rows)
    }

    @objc private func durationChanged() { customRow.isHidden = durations.titleOfSelectedItem != "Custom…" }
    @objc private func cancel() { onButton?(false) }
    @objc private func approve() { onButton?(true) }

    /// The custom duration in minutes, or nil when out of 1..maxMinutes.
    func customMinutes() -> Int? {
        guard let n = Int(customAmount.stringValue.trimmingCharacters(in: .whitespaces)), n > 0 else { return nil }
        let minutes = customUnit.indexOfSelectedItem == 1 ? n * 60 : n
        return minutes <= ask.maxMinutes ? minutes : nil
    }

    /// nil (with `problem` set) when the input is not usable yet.
    func answer() -> PassphraseAnswer? {
        let p = field.stringValue.precomposedStringWithCanonicalMapping
        guard !p.isEmpty else { show("Enter the passphrase."); return nil }
        var grant: GrantPick?
        if ask.canGrant {
            let title = durations.titleOfSelectedItem ?? "Once"
            if let preset = Self.presets.first(where: { $0.0 == title }) {
                grant = .minutes(preset.1)
            } else if title == "Until the screen locks" {
                grant = .untilLock
            } else if title == "Custom…" {
                guard let m = customMinutes() else { show("Enter 1 to \(ask.maxMinutes) minutes (at most \(ask.maxMinutes / 60) hours)."); return nil }
                grant = .minutes(m)
            }
        }
        return PassphraseAnswer(passphrase: p, grant: grant)
    }

    func show(_ text: String) {
        problem.stringValue = text
        problem.isHidden = false
    }

    func clear() { field.stringValue = "" }
}

// MARK: Setup sheet

@MainActor
final class SetupSheet: NSObject {
    static let minChars = 8
    let first = UI.secureField("New passphrase")
    let second = UI.secureField("Repeat the passphrase")
    let problem = UI.label("", secondary: true)
    private(set) var view: NSView!
    var onButton: ((_ create: Bool) -> Void)?

    override init() {
        super.init()
        problem.textColor = UI.errorTextColor
        problem.isHidden = true
        view = UI.sheet([
            UI.heading("Create your vault", subtitle: "A private home for your development secrets."),
            UI.field("Passphrase", control: first, hint: "Use at least \(Self.minChars) characters. Keep it somewhere safe."),
            UI.field("Confirm passphrase", control: second),
            UI.label("Use Touch ID for everyday approvals. Your passphrase is the recovery option when Touch ID is unavailable.", secondary: true),
            problem, UI.separator(),
            UI.buttonRow([UI.button("Cancel", self, #selector(cancel), key: "\u{1b}"), UI.button("Create vault", self, #selector(create), key: "\r")]),
        ])
    }

    @objc private func cancel() { onButton?(false) }
    @objc private func create() { onButton?(true) }

    func answer() -> String? {
        let a = first.stringValue.precomposedStringWithCanonicalMapping
        let b = second.stringValue.precomposedStringWithCanonicalMapping
        if a.count < Self.minChars { show("The passphrase must be at least \(Self.minChars) characters."); return nil }
        if a != b { show("The two passphrases do not match."); second.stringValue = ""; return nil }
        return a
    }

    func show(_ text: String) {
        problem.stringValue = text
        problem.isHidden = false
    }

    func clear() {
        first.stringValue = ""
        second.stringValue = ""
    }
}

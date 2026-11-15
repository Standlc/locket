import AppKit

/// The few native views that handle plaintext, so it never enters the WebContent process:
/// the passphrase sheet (NSSecureTextField), the reveal popover, the value editor (single or multi-line).
@MainActor
enum NativeViews {
    static func label(_ text: String, bold: Bool = false, mono: Bool = false, secondary: Bool = false) -> NSTextField {
        let f = NSTextField(labelWithString: text)
        f.font = mono ? .monospacedSystemFont(ofSize: 12, weight: .regular)
            : (bold ? .boldSystemFont(ofSize: 13) : .systemFont(ofSize: 12))
        if secondary { f.textColor = .secondaryLabelColor }
        f.isSelectable = false                 // no selection: nothing for Services / Look Up / drag to pick up
        f.lineBreakMode = .byTruncatingMiddle
        return f
    }

    static func stack(_ views: [NSView], spacing: CGFloat = 10, insets: CGFloat = 20) -> NSStackView {
        let s = NSStackView(views: views)
        s.orientation = .vertical
        s.alignment = .leading
        s.spacing = spacing
        s.edgeInsets = NSEdgeInsets(top: insets, left: insets, bottom: insets, right: insets)
        return s
    }

    static func buttons(_ titles: [String], target: AnyObject?, action: Selector?) -> NSStackView {
        let bs = titles.enumerated().map { i, t -> NSButton in
            let b = NSButton(title: t, target: target, action: action)
            b.tag = i
            b.bezelStyle = .rounded
            if i == titles.count - 1 { b.keyEquivalent = "\r" }
            if t == "Cancel" { b.keyEquivalent = "\u{1b}" }
            return b
        }
        let row = NSStackView(views: bs)
        row.orientation = .horizontal
        row.spacing = 8
        return row
    }

    /// Passphrase fallback: a sheet on the window. NSSecureTextField turns on secure event input while focused,
    /// is never spell-checked, never autocorrected, and cannot be copied from.
    static func passphraseSheet(reason: String, target: AnyObject? = nil, action: Selector? = nil) -> (NSView, NSSecureTextField) {
        let field = NSSecureTextField(string: "")
        field.placeholderString = "Vault passphrase"
        field.contentType = nil                       // no AutoFill heuristics (see README: verify manually)
        field.translatesAutoresizingMaskIntoConstraints = false
        field.widthAnchor.constraint(equalToConstant: 320).isActive = true
        let v = stack([
            label("Load Secrets needs your passphrase", bold: true),
            label("to \(reason). Touch ID is not available right now.", secondary: true),
            field,
            buttons(["Cancel", "Unlock"], target: target, action: action),
        ])
        return (v, field)
    }

    /// Reveal popover content: the value, not selectable, and how long it stays.
    static func revealView(name: String, value: String, seconds: Int) -> NSView {
        let shown = NSTextField(wrappingLabelWithString: value)
        shown.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        shown.isSelectable = false
        shown.lineBreakMode = .byCharWrapping
        shown.maximumNumberOfLines = 6
        shown.preferredMaxLayoutWidth = 380
        return stack([label(name, bold: true, mono: true), shown, label("Hides in \(seconds) s", secondary: true)],
                     spacing: 6, insets: 14)
    }

    /// Value editor for add/edit. Every substitution, check and completion is off; no undo history keeps the text.
    static func valueEditor(name: String, target: AnyObject? = nil, action: Selector? = nil) -> (NSView, NSTextView) {
        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 380, height: 90))
        configureSecretTextView(text)
        let scroll = NSScrollView(frame: text.frame)
        scroll.documentView = text
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.widthAnchor.constraint(equalToConstant: 380).isActive = true
        scroll.heightAnchor.constraint(equalToConstant: 90).isActive = true
        let v = stack([label("New value for \(name)", bold: true), scroll, buttons(["Cancel", "Save"], target: target, action: action)])
        return (v, text)
    }

    static func configureSecretTextView(_ t: NSTextView) {
        t.isRichText = false
        t.importsGraphics = false
        t.allowsUndo = false
        t.isContinuousSpellCheckingEnabled = false
        t.isGrammarCheckingEnabled = false
        t.isAutomaticSpellingCorrectionEnabled = false
        t.isAutomaticQuoteSubstitutionEnabled = false
        t.isAutomaticDashSubstitutionEnabled = false
        t.isAutomaticTextReplacementEnabled = false
        t.isAutomaticTextCompletionEnabled = false
        t.isAutomaticDataDetectionEnabled = false
        t.isAutomaticLinkDetectionEnabled = false
        t.smartInsertDeleteEnabled = false
        t.usesFindBar = false
        t.usesInspectorBar = false
        t.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
    }

    static func secretTextViewFlags(_ t: NSTextView) -> [String: Bool] {
        [
            "richText": t.isRichText, "allowsUndo": t.allowsUndo, "spellCheck": t.isContinuousSpellCheckingEnabled,
            "grammar": t.isGrammarCheckingEnabled, "autocorrect": t.isAutomaticSpellingCorrectionEnabled,
            "quotes": t.isAutomaticQuoteSubstitutionEnabled, "dashes": t.isAutomaticDashSubstitutionEnabled,
            "replacement": t.isAutomaticTextReplacementEnabled, "completion": t.isAutomaticTextCompletionEnabled,
            "dataDetection": t.isAutomaticDataDetectionEnabled, "links": t.isAutomaticLinkDetectionEnabled,
        ]
    }

    /// Same offscreen technique as the helper's panel-snapshot: cacheDisplay into a bitmap, no window on screen.
    static func render(_ view: NSView, to path: String, appearance name: NSAppearance.Name = .aqua, scale: CGFloat = 2) throws -> (Int, Int) {
        guard let appearance = NSAppearance(named: name) else { throw SocketError(op: "appearance", code: EINVAL) }
        view.appearance = appearance
        view.layoutSubtreeIfNeeded()
        let size = view.fittingSize
        view.frame = NSRect(origin: .zero, size: size)
        view.layoutSubtreeIfNeeded()
        let w = Int((size.width * scale).rounded()), h = Int((size.height * scale).rounded())
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8,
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

/// Live versions, used only with --visible (MANUAL.md). Never run by run.sh.
@MainActor
final class LivePresenters: NSObject {
    let window: NSWindow
    let webView: NSView
    private var popover: NSPopover?
    private var sheetContinuation: CheckedContinuation<String?, Never>?
    private var field: NSSecureTextField?

    init(window: NSWindow, webView: NSView) {
        self.window = window
        self.webView = webView
    }

    func askPassphrase(reason: String) async -> String? {
        let (view, field) = NativeViews.passphraseSheet(reason: reason, target: self, action: #selector(sheetButton(_:)))
        self.field = field
        let sheet = NSWindow(contentRect: NSRect(origin: .zero, size: view.fittingSize), styleMask: [.titled], backing: .buffered, defer: false)
        sheet.contentView = view
        sheet.isRestorable = false
        sheet.initialFirstResponder = field
        return await withCheckedContinuation { cont in
            sheetContinuation = cont
            window.beginSheet(sheet)
        }
    }

    @objc private func sheetButton(_ sender: NSButton) {
        let value = sender.tag == 1 ? field?.stringValue : nil
        field?.stringValue = ""
        if let sheet = window.attachedSheet { window.endSheet(sheet) }
        sheetContinuation?.resume(returning: value)
        sheetContinuation = nil
    }

    private var valueContinuation: CheckedContinuation<Data?, Never>?
    private var editor: NSTextView?

    func askValue(name: String) async -> Data? {
        let (view, text) = NativeViews.valueEditor(name: name, target: self, action: #selector(editorButton(_:)))
        editor = text
        let sheet = NSWindow(contentRect: NSRect(origin: .zero, size: view.fittingSize), styleMask: [.titled], backing: .buffered, defer: false)
        sheet.contentView = view
        sheet.isRestorable = false
        sheet.initialFirstResponder = text
        return await withCheckedContinuation { cont in
            valueContinuation = cont
            window.beginSheet(sheet)
        }
    }

    @objc private func editorButton(_ sender: NSButton) {
        let value = sender.tag == 1 ? editor.map { Data($0.string.utf8) } : nil
        editor?.string = ""
        if let sheet = window.attachedSheet { window.endSheet(sheet) }
        valueContinuation?.resume(returning: value)
        valueContinuation = nil
    }

    func reveal(name: String, value: Data, anchor: NSRect?, seconds: Int) -> Int {
        popover?.close()
        let text = String(decoding: value, as: UTF8.self)
        let vc = NSViewController()
        vc.view = NativeViews.revealView(name: name, value: text, seconds: seconds)
        let p = NSPopover()
        p.contentViewController = vc
        p.behavior = .transient
        var r = anchor ?? NSRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1)
        if !webView.isFlipped { r.origin.y = webView.bounds.height - r.origin.y - r.height }
        p.show(relativeTo: r, of: webView, preferredEdge: .maxY)
        popover = p
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds)) { [weak self, weak p] in
            MainActor.assumeIsolated {
                guard let p, self?.popover === p else { return }
                p.close()
                self?.popover = nil
            }
        }
        return seconds
    }
}

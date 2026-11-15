import AppKit
import WebKit

/// WKWebView with the native context menu emptied (Copy, Look Up, Services, Inspect Element, Reload…). The page also
/// cancels `contextmenu`; this is the backstop.
@MainActor
final class HardenedWebView: WKWebView {
    private(set) var menusStripped = 0

    static func strip(_ menu: NSMenu) { menu.removeAllItems() }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        Self.strip(menu)
        menusStripped += 1
        super.willOpenMenu(menu, with: event)
    }
}

/// Covers the web view while a request of this window waits for approval: clicks in the page are swallowed (a click
/// would cancel a Touch ID sheet). Not `ignoresMouseEvents`, which would pass clicks to windows behind.
@MainActor
final class ClickShield: NSView {
    var active = false
    private(set) var swallowed = 0

    override func hitTest(_ point: NSPoint) -> NSView? { active ? self : nil }
    override func mouseDown(with event: NSEvent) { swallowed += 1 }
    override func rightMouseDown(with event: NSEvent) { swallowed += 1 }
    override func otherMouseDown(with event: NSEvent) { swallowed += 1 }
    override func scrollWheel(with event: NSEvent) {}
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { false }
}

/// WebKit consumes mouse events even over blank page padding. Hand the empty top edge to AppKit explicitly.
@MainActor
final class WindowDragRegion: NSView {
    static let height: CGFloat = 24                 // the minimum top padding of .pane in app.css

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
}

/// The one window: a hardened WKWebView showing lsw://app/index.html. Offscreen (never ordered front) in test modes.
@MainActor
final class WebWindow: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    let webView: HardenedWebView
    let window: NSWindow
    let shield = ClickShield()
    let scheme: AppSchemeHandler
    let development: DevelopmentOrigin?
    private weak var bridge: Bridge?
    private(set) var blockedNavigations: [String] = []
    private(set) var blockedPopups: [String] = []
    private(set) var blockedDialogs = 0
    private(set) var contentProcessTerminations = 0
    private var loadWaiters: [CheckedContinuation<Bool, Never>] = []
    /// Closing the window quits the app (ARCHITECTURE §15.1); tests replace it.
    var onClose: (@MainActor () -> Void)?
    /// The page is about to load again (WebContent crash): the bridge waits for the next `ready`.
    var onReload: (@MainActor () -> Void)?

    static let contentSize = NSSize(width: 980, height: 640)

    init(webRoot: URL, bridge: Bridge, inspectable: Bool, development: DevelopmentOrigin? = nil) {
        scheme = AppSchemeHandler(root: webRoot)
        self.development = development

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()              // no disk cache, cookies, storage, IndexedDB
        cfg.setURLSchemeHandler(scheme, forURLScheme: AppSchemeHandler.scheme)
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.preferences.isFraudulentWebsiteWarningEnabled = false   // Safe Browsing would do network lookups
        cfg.preferences.isElementFullscreenEnabled = false
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        cfg.allowsAirPlayForMediaPlayback = false
        cfg.suppressesIncrementalRendering = false
        cfg.userContentController.addUserScript(WKUserScript(
            source: Bridge.bootstrap(bridge.documentId), injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        cfg.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: Bridge.name)

        let frame = NSRect(origin: .zero, size: Self.contentSize)
        webView = HardenedWebView(frame: frame, configuration: cfg)
        webView.allowsLinkPreview = false
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        webView.autoresizingMask = [.width, .height]
        if #available(macOS 13.3, *) { webView.isInspectable = inspectable }   // release: always false
        webView.unregisterDraggedTypes()                                       // nothing can be dropped in

        let container = NSView(frame: frame)
        container.autoresizesSubviews = true
        container.addSubview(webView)
        let dragRegion = WindowDragRegion(frame: NSRect(x: 0, y: frame.height - WindowDragRegion.height,
                                                        width: frame.width, height: WindowDragRegion.height))
        dragRegion.autoresizingMask = [.width, .minYMargin]
        container.addSubview(dragRegion)
        shield.frame = frame
        shield.autoresizingMask = [.width, .height]
        container.addSubview(shield)

        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
        window.title = development == nil ? "Load Secrets" : "Load Secrets — Development"
        // Keep the native controls while the page fills the entire window; WindowDragRegion handles dragging.
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        window.isRestorable = false                   // no Saved Application State
        window.tabbingMode = .disallowed
        window.sharingType = .none                    // best effort (MANUAL M17); not relied upon
        window.minSize = NSSize(width: 760, height: 460)
        window.contentView = container
        window.unregisterDraggedTypes()

        super.init()
        self.bridge = bridge
        bridge.webView = webView
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.delegate = self
    }

    // MARK: Loading

    func load() async -> Bool {
        webView.load(URLRequest(url: development?.url ?? AppSchemeHandler.startURL))
        return await withCheckedContinuation { loadWaiters.append($0) }
    }

    private func finishLoad(_ ok: Bool) {
        let waiters = loadWaiters
        loadWaiters = []
        for w in waiters { w.resume(returning: ok) }
    }

    private func prepareDocument() {
        onReload?()
        guard let bridge else { return }
        webView.configuration.userContentController.removeAllUserScripts()
        webView.configuration.userContentController.addUserScript(WKUserScript(
            source: Bridge.bootstrap(bridge.documentId), injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finishLoad(true) }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        Log.diag("navigation failed: \(error.localizedDescription)")
        finishLoad(false)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        Log.diag("provisional navigation failed: \(error.localizedDescription)")
        finishLoad(false)
    }

    /// Only our origin, only the main frame. Everything else (https:, file:, about:, data:, subframes) is cancelled.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let trustedOrigin = development.map { $0.contains(url) } ?? AppSchemeHandler.isOurs(url)
        if trustedOrigin, navigationAction.targetFrame?.isMainFrame == true {
            prepareDocument()
            decisionHandler(.allow)
        } else {
            blockedNavigations.append(url?.absoluteString ?? "<nil>")
            decisionHandler(.cancel)
        }
    }

    /// WebContent crashed or was killed: load the app again in a fresh process; unsaved form drafts are discarded.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        contentProcessTerminations += 1
        Log.event("webcontent_terminated", ["count": contentProcessTerminations])
        prepareDocument()
        webView.load(URLRequest(url: development?.url ?? AppSchemeHandler.startURL))
    }

    /// Closing the window quits the app, explicitly: AppKit's applicationShouldTerminateAfterLastWindowClosed only
    /// counts windows that were on screen (window spike, lifecycle.close-window-quits).
    func windowWillClose(_ notification: Notification) {
        if let onClose { onClose() } else { DispatchQueue.main.async { NSApp.terminate(nil) } }
    }

    // MARK: UI delegate: no popups, no JS dialogs, no file pickers

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        blockedPopups.append(navigationAction.request.url?.absoluteString ?? "<nil>")
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        blockedDialogs += 1
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
        blockedDialogs += 1
        completionHandler(false)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (String?) -> Void) {
        blockedDialogs += 1
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        blockedDialogs += 1
        completionHandler(nil)
    }

    // MARK: Helpers (tests and the show hook)

    func js(_ body: String, _ args: [String: Any] = [:]) async throws -> Any? {
        try await webView.callAsyncJavaScript(body, arguments: args, in: nil, contentWorld: .page)
    }

    /// Polls a JS boolean expression (React renders asynchronously).
    func waitFor(_ expression: String, _ args: [String: Any] = [:], timeout: TimeInterval = 5) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let v = try? await js("return !!(\(expression))", args) as? Bool, v { return true }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return false
    }

    /// WKWebView.takeSnapshot works on a window that was never ordered on screen.
    func snapshot(to path: String) async throws -> (Int, Int) {
        // Offscreen WebKit pauses CSS transitions, leaving controls midway through a theme change. These snapshots
        // are test-only; finish at the requested appearance without changing animation in the live app.
        _ = try await js("""
            if (!document.documentElement.hasAttribute('data-snapshot-static')) {
                document.styleSheets[0].insertRule('* , *::before, *::after { transition: none !important; animation: none !important; }');
                document.documentElement.setAttribute('data-snapshot-static', '');
            }
            return true;
            """)
        let image = try await webView.takeSnapshot(configuration: WKSnapshotConfiguration())
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw SocketError(op: "snapshot: no CGImage", code: EIO)
        }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:]) else { throw SocketError(op: "png", code: EIO) }
        try png.write(to: URL(fileURLWithPath: path), options: .atomic)
        return (cg.width, cg.height)
    }
}

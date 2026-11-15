import AppKit
import WebKit

/// WKWebView with the native context menu emptied (Copy, Look Up, Services, Inspect Element, Reload...).
/// The page also cancels `contextmenu`; this is the backstop.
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

/// The one window: a hardened WKWebView showing lsw://app/index.html. Offscreen (never ordered front) unless `visible`.
@MainActor
final class WebWindow: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    let webView: HardenedWebView
    let window: NSWindow
    let scheme: AppSchemeHandler
    let bridge: Bridge
    private(set) var blockedNavigations: [String] = []
    private(set) var blockedPopups: [String] = []
    private(set) var contentProcessTerminations = 0
    private var loadWaiters: [CheckedContinuation<Bool, Never>] = []
    private var loadResult: Bool?

    static let contentSize = NSSize(width: 980, height: 620)

    init(webRoot: URL, bridge: Bridge, inspectable: Bool = false) {
        self.bridge = bridge
        scheme = AppSchemeHandler(root: webRoot)

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()              // no disk cache, cookies, storage, IndexedDB
        cfg.setURLSchemeHandler(scheme, forURLScheme: AppSchemeHandler.scheme)
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.preferences.isFraudulentWebsiteWarningEnabled = false   // Safe Browsing would do network lookups
        cfg.preferences.isElementFullscreenEnabled = false
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        cfg.allowsAirPlayForMediaPlayback = false
        cfg.userContentController.addUserScript(WKUserScript(
            source: Bridge.bootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        cfg.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: Bridge.name)

        webView = HardenedWebView(frame: NSRect(origin: .zero, size: Self.contentSize), configuration: cfg)
        webView.allowsLinkPreview = false
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        if #available(macOS 13.3, *) { webView.isInspectable = inspectable }   // release builds: always false
        webView.unregisterDraggedTypes()                                       // nothing can be dropped in

        window = NSWindow(contentRect: NSRect(origin: .zero, size: Self.contentSize),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Load Secrets"
        window.isReleasedWhenClosed = false
        window.isRestorable = false                   // no Saved Application State
        window.tabbingMode = .disallowed
        window.sharingType = .none                    // best effort: excluded from window capture APIs
        window.minSize = NSSize(width: 720, height: 420)
        window.contentView = webView

        super.init()
        bridge.webView = webView
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.delegate = self
    }

    // MARK: Loading

    func load() async -> Bool {
        webView.load(URLRequest(url: AppSchemeHandler.startURL))
        return await withCheckedContinuation { loadWaiters.append($0) }
    }

    private func finishLoad(_ ok: Bool) {
        loadResult = ok
        let waiters = loadWaiters
        loadWaiters = []
        for w in waiters { w.resume(returning: ok) }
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
        if AppSchemeHandler.isOurs(url), navigationAction.targetFrame?.isMainFrame == true {
            decisionHandler(.allow)
        } else {
            blockedNavigations.append(url?.absoluteString ?? "<nil>")
            decisionHandler(.cancel)
        }
    }

    /// WebContent crashed or was killed: load the app again in a fresh process. Its state comes back from the daemon;
    /// nothing secret lived in the page, so nothing is lost.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        contentProcessTerminations += 1
        Log.event("webcontent_terminated", ["count": contentProcessTerminations])
        webView.load(URLRequest(url: AppSchemeHandler.startURL))
    }

    /// "Closing the window quits it" (docs/v2-decisions.md §5), explicitly: AppKit's
    /// applicationShouldTerminateAfterLastWindowClosed only counts windows that were on screen.
    func windowWillClose(_ notification: Notification) {
        DispatchQueue.main.async { NSApp.terminate(nil) }
    }

    // MARK: UI delegate: no popups, no JS dialogs, no file pickers

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        blockedPopups.append(navigationAction.request.url?.absoluteString ?? "<nil>")
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
        completionHandler(false)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (String?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        completionHandler(nil)
    }

    // MARK: Helpers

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
        let image = try await webView.takeSnapshot(configuration: WKSnapshotConfiguration())
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw SocketError(op: "snapshot: no CGImage", code: EIO)
        }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:]) else { throw SocketError(op: "png", code: EIO) }
        try png.write(to: URL(fileURLWithPath: path), options: .atomic)
        return (cg.width, cg.height)
    }

    /// Private (`_webProcessIdentifier`), spike evidence only: the pid of this view's WebContent process.
    var webContentPid: Int32 {
        (webView.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value ?? -1
    }
}

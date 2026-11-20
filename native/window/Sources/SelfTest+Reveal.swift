import AppKit

extension SelfTest {
    func revealChecks() async {
        _ = await click("[data-reveal=PSQL_URL]")
        let inline = await ww.waitFor("document.querySelector('[data-revealed-value=PSQL_URL]')?.textContent === v", ["v": Self.fakeValue])
        let field = await js("""
            const value = document.querySelector('[data-revealed-value=PSQL_URL]');
            if (!value) return false;
            const selection = window.getSelection();
            selection.selectAllChildren(value);
            const selected = selection.toString() === value.textContent;
            selection.removeAllRanges();
            return !value.matches('input, textarea') && !value.isContentEditable && selected
              && value.closest('[data-entry]')?.dataset.entry === 'PSQL_URL'
              && getComputedStyle(value).textOverflow === 'ellipsis';
            """) as? Bool == true
        let lastGet = logged("get").last ?? [:]
        check("reveal.inline-text-selectable", inline && field && lastGet["purpose"] as? String == "reveal"
              && lastGet["deliver"] == nil && leaks(bridge.replies.joined()).isEmpty,
              ["plainTextAndSelectable": field, "diagnosticsRedacted": leaks(bridge.replies.joined()).isEmpty,
               "snapshots": await both("window-inline-reveal")])
        _ = await click("[data-reveal=PSQL_URL]")
        let hidden = await ww.waitFor("!document.querySelector('[data-revealed-value]')")
        let hiddenHTML = await html()
        check("reveal.hide-clears-value", hidden && leaks(hiddenHTML).isEmpty)

        let readsBefore = logged("get").count
        let stale = await js("""
            return await window.webkit.messageHandlers.secrets.postMessage({
              call: 'reveal', documentId: 'old-page', projectId: p, env: 'prod', name: 'PSQL_URL'
            });
            """, ["p": Self.api]) as? [String: Any]
        check("reveal.rejects-stale-document", J.bool(stale?["ok"]) == false && stale?["revealedValue"] == nil
              && logged("get").count == readsBefore)

        let read: [String: Any] = ["call": "reveal", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY"]
        let asksBefore = canned.asks.count
        canned.passphrases = [nil]
        let cancelled = await call(read)
        canned.passphrases = [Self.passphrase]
        let first = await call(read)
        let second = await call(read)
        check("reveal.fresh-approval-and-cancellation", J.bool(cancelled["cancelled"]) == true && cancelled["revealedValue"] == nil
              && first["revealedValue"] as? String == Self.fakeValue && second["revealedValue"] as? String == Self.fakeValue
              && J.int(first["hidesInSeconds"]) == 5 && canned.asks.count == asksBefore + 3 && canned.asks.last?.canGrant == false
              && leaks(bridge.replies.joined()).isEmpty,
              ["approvals": canned.asks.count - asksBefore, "diagnosticsRedacted": leaks(bridge.replies.joined()).isEmpty])

        // A lock arriving while the agent is reading must discard the approved text before replying to WebKit.
        setMode("slow-read")
        let beforeSlow = logged("get").count
        _ = await js("""
            window.__pendingReveal = window.webkit.messageHandlers.secrets.postMessage({
              call: 'reveal', documentId: window.__secretsBridge.documentId, projectId: p, env: 'prod', name: 'PSQL_URL'
            });
            return true;
            """, ["p": Self.api])
        for _ in 0..<50 {
            if logged("get").count > beforeSlow { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        bridge.sessionLocked()
        let locked = await js("const reply = await window.__pendingReveal; delete window.__pendingReveal; return reply") as? [String: Any]
        check("reveal.lock-discards-pending-value", J.bool(locked?["cancelled"]) == true && locked?["revealedValue"] == nil)
        setMode("normal")
        _ = await call(["call": "window_session", "action": "unlock"])
        nudge()
        _ = await ww.waitFor("!!document.querySelector('[data-copy=STRIPE_KEY]')")

        // Copy stays a separate agent operation with fresh approval and no plaintext reply.
        setMode("copy-passphrase")
        let beforeCopy = logged("get").count
        let copyAsks = canned.asks.count
        let pb = NSPasteboard.general.changeCount
        let copied = await call(["call": "copy", "projectId": Self.api, "env": "prod", "name": "PSQL_URL"])
        let copyGets = Array(logged("get").dropFirst(beforeCopy))
        check("reveal.copy-still-authenticates", J.bool(copied["ok"]) == true && copyGets.count == 2
              && copyGets.allSatisfy { $0["purpose"] as? String == "copy" && $0["deliver"] as? String == "clipboard" }
              && canned.asks.count == copyAsks + 1 && NSPasteboard.general.changeCount == pb && leaks(Log.json(copied)).isEmpty)
        setMode("normal")
    }
}

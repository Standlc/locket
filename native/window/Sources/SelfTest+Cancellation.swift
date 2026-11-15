import AppKit

extension SelfTest {
    func cancellationChecks() async {
        let reads: [[String: Any]] = ["reveal", "copy", "reveal_edit_value"].map {
            ["call": $0, "projectId": Self.api, "env": "prod", "name": "PSQL_URL"]
        }
        let unlock: [String: Any] = ["call": "window_session", "action": "unlock"]
        let asksBefore = canned.asks.count
        let revealsBefore = canned.revealed.count
        let pasteboardBefore = NSPasteboard.general.changeCount
        setMode("auth-cancelled")
        for body in [unlock] + reads {
            let reply = await call(body)
            check("authentication.cancelled-\(body["call"] as? String ?? "?")",
                  J.bool(reply["ok"]) == false && J.bool(reply["cancelled"]) == true
                  && reply["error"] == nil && reply["editValue"] == nil && reply["response"] == nil
                  && !approval.busy && !ww.shield.active, ["reply": reply])
        }
        check("authentication.cancellation-has-no-side-effects", canned.asks.count == asksBefore
              && canned.revealed.count == revealsBefore && NSPasteboard.general.changeCount == pasteboardBefore)

        // Exercise the full page → native → daemon → page path, including error toast rendering.
        for (mode, message) in [("auth-cancelled", ""), ("auth-timeout", "no answer within 60 s")] {
            setMode(mode)
            let before = logged("get").count
            let clicked = await click("[data-copy=PSQL_URL]")
            for _ in 0..<50 {
                if logged("get").count > before { break }
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
            let finished = await ww.waitFor("document.querySelector('[data-testid=app]')?.getAttribute('aria-busy') === 'false'")
            let feedback = await ww.waitFor(message.isEmpty
                ? "!document.querySelector('[data-testid=notice]')"
                : "document.querySelector('[data-testid=notice]')?.textContent.includes('no answer within 60 s') === true")
            check("authentication.\(mode)-toast", clicked && finished && feedback && logged("get").count == before + 1)
        }
        _ = await click("button[aria-label=Dismiss]")

        setMode("auth-cancelled-retry")
        canned.passphrases = [Self.passphrase]
        let retry = await call(unlock)
        check("authentication.cancelled-after-passphrase-retry", J.bool(retry["cancelled"]) == true
              && retry["error"] == nil && canned.asks.count == asksBefore + 1, ["reply": retry])

        setMode("auth-failed")
        let failed = await call(reads[0])
        check("authentication.failure-remains-an-error", J.bool(failed["ok"]) == false
              && failed["cancelled"] == nil && (failed["error"] as? [String: Any])?["code"] as? String == "bad_passphrase",
              ["reply": failed])
        setMode("normal")
    }
}

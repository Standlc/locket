import AppKit
import Foundation

extension SelfTest {
    func editChecks() async {
        let beforeWrites = logged("update_entry").count
        let invalid: [[String: Any]] = [
            ["call": "edit_entry", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY"],
            ["call": "edit_entry", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY", "value": 42],
            ["call": "edit_entry", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY", "toEnv": ""],
            ["call": "edit_entry", "projectId": "", "env": "prod", "name": "STRIPE_KEY", "toName": "RENAMED"],
            ["call": "edit_entry", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY", "value": String(repeating: "x", count: 1_048_577)],
        ]
        var refused = true
        for body in invalid { refused = J.bool((await call(body))["ok"]) == false && refused }
        check("edit.rejects-invalid-calls-before-writing", refused && logged("update_entry").count == beforeWrites)

        let read: [String: Any] = ["call": "reveal_edit_value", "projectId": Self.api, "env": "prod", "name": "STRIPE_KEY"]
        let beforeAsks = canned.asks.count
        canned.passphrases = [nil]
        let cancelled = await call(read)
        check("edit.reveal-cancelled-without-value", J.bool(cancelled["cancelled"]) == true && cancelled["editValue"] == nil)
        canned.passphrases = [Self.passphrase, Self.passphrase]
        let shown = await call(read)
        let shownAgain = await call(read)
        check("edit.reveal-requires-fresh-approval", shown["editValue"] as? String == Self.fakeValue
              && shownAgain["editValue"] as? String == Self.fakeValue && canned.asks.count == beforeAsks + 3
              && canned.asks.last?.canGrant == false && leaks(bridge.replies.joined()).isEmpty,
              ["approvals": canned.asks.count - beforeAsks, "diagnosticsRedacted": leaks(bridge.replies.joined()).isEmpty])

        _ = await call(["call": "set_value", "project": ["id": Self.billing], "env": "prod", "name": "EDIT_TEST",
                        "kind": "value", "replace": false, "value": Self.newValue])
        let asksBeforeSave = canned.asks.count
        let edited = await call(["call": "edit_entry", "projectId": Self.billing, "env": "prod", "name": "EDIT_TEST",
                                 "toName": "EDITED_TEST", "value": Self.newValue])
        let request = logged("update_entry").last ?? [:]
        check("edit.saves-one-atomic-request", J.bool(edited["ok"]) == true && logged("update_entry").count == beforeWrites + 1
              && request["toName"] as? String == "EDITED_TEST" && request["name"] as? String == "EDIT_TEST"
              && (request["value"] as? String).flatMap { Data(base64Encoded: $0) } == Data(Self.newValue.utf8)
              && canned.asks.count == asksBeforeSave && leaks(Log.json(edited)).isEmpty)
        _ = await call(["call": "request", "body": ["type": "remove", "project": ["id": Self.billing], "env": "prod", "name": "EDITED_TEST"]])
    }
}

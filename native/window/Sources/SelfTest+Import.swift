import AppKit
import Foundation

extension SelfTest {
    /// Picker previews are explicit new drafts. Agent responses and recorded diagnostics still cannot expose values.
    func importChecks() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("load-secrets-import-\(UUID().uuidString)")
        let path = root.appendingPathComponent(".env").path
        let directoryHint = paths.home + "/fake-project-directory"
        let source = "IMPORT_TEST=FAKE-IMPORTED-DRAFT-51c2\nEMPTY=\n"
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try source.write(toFile: path, atomically: true, encoding: .utf8)
            try root.path.write(toFile: directoryHint, atomically: true, encoding: .utf8)
        } catch { check("import.fixture", false); return }
        let canonicalRoot = HomePaths.realPath(root.path) ?? root.path
        defer {
            canned.importFile = nil
            canned.beforeImportChoice = nil
            try? FileManager.default.removeItem(at: root)
            try? FileManager.default.removeItem(atPath: directoryHint)
            try? FileManager.default.removeItem(atPath: paths.home + "/private-import.env")
        }
        canned.importFile = path
        let beforeImports = logged("import").count
        let beforeAsks = canned.asks.count
        let preview = await call(["call": "choose_import_file", "projectId": Self.billing])
        let file = preview["importFile"] as? [String: Any]
        let exactPreview = file?["text"] as? String == source && file?["name"] as? String == ".env"
        let pickerDirectory = canned.importDirectories.last ?? nil
        check("import.picker-repo-directory-and-draft-only", exactPreview && pickerDirectory == canonicalRoot
              && logged("import").count == beforeImports && canned.asks.count == beforeAsks
              && !bridge.replies.joined().contains("FAKE-IMPORTED-DRAFT"),
              ["previewExact": exactPreview, "repoDirectory": pickerDirectory == canonicalRoot,
               "noWrite": logged("import").count == beforeImports, "noNewApproval": canned.asks.count == beforeAsks])

        canned.importFile = nil
        let cancelled = await call(["call": "choose_import_file", "projectId": Self.billing])
        check("import.picker-cancel-does-not-write", J.bool(cancelled["cancelled"]) == true && logged("import").count == beforeImports)
        canned.importFile = path
        setMode("import-directory-leak")
        let leak = await call(["call": "choose_import_file", "projectId": Self.billing])
        setMode("normal")
        check("import.directory-reply-exact-metadata", J.bool(leak["ok"]) == false && leaks(Log.json(leak)).isEmpty)

        let badUTF8 = root.appendingPathComponent("bad.env").path
        let oversized = root.appendingPathComponent("large.env").path
        let nulFile = root.appendingPathComponent("nul.env").path
        let privateFile = paths.home + "/private-import.env"
        let privateLink = root.appendingPathComponent("private.env").path
        let privateHardLink = root.appendingPathComponent("private-hardlink.env").path
        let fifo = root.appendingPathComponent("pipe.env").path
        try? Data([0xff, 0xfe, 0xfd]).write(to: URL(fileURLWithPath: badUTF8))
        try? Data(repeating: 65, count: ImportFile.maxBytes + 1).write(to: URL(fileURLWithPath: oversized))
        try? Data("A=one\u{0}two".utf8).write(to: URL(fileURLWithPath: nulFile))
        try? source.write(toFile: privateFile, atomically: true, encoding: .utf8)
        try? FileManager.default.createSymbolicLink(atPath: privateLink, withDestinationPath: privateFile)
        try? FileManager.default.linkItem(atPath: privateFile, toPath: privateHardLink)
        _ = mkfifo(fifo, 0o600)
        var refusedFiles = true
        for badPath in [badUTF8, oversized, nulFile, privateFile, privateLink, privateHardLink, root.path, fifo] {
            canned.importFile = badPath
            let result = await call(["call": "choose_import_file", "projectId": Self.billing])
            refusedFiles = refusedFiles && J.bool(result["ok"]) == false && result["importFile"] == nil && !Log.json(result).contains("FAKE-IMPORTED-DRAFT")
        }
        check("import.picker-refuses-unsafe-files", refusedFiles && logged("import").count == beforeImports,
              ["invalidUTF8OversizeNulPrivateLinksDirectoryFifo": refusedFiles])

        canned.importFile = path
        canned.beforeImportChoice = { self.bridge.sessionLocked() }
        let lockedPreview = await call(["call": "choose_import_file", "projectId": Self.billing])
        canned.beforeImportChoice = nil
        let lockedSave = await call(["call": "import_values", "projectId": Self.billing, "env": "prod", "entries": [["name": "X", "value": "draft"]]])
        check("import.lock-during-picker-discards-draft", J.bool(lockedPreview["cancelled"]) == true && lockedPreview["importFile"] == nil
              && J.bool(lockedSave["ok"]) == false && logged("import").count == beforeImports)
        canned.passphrases = [Self.passphrase]
        _ = await call(["call": "window_session", "action": "unlock"])

        canned.beforeImportChoice = { self.bridge.pageReloading() }
        let stalePreview = await call(["call": "choose_import_file", "projectId": Self.billing])
        canned.beforeImportChoice = nil
        check("import.navigation-during-picker-discards-draft", J.bool(stalePreview["cancelled"]) == true && stalePreview["importFile"] == nil)
        _ = await ww.load()
        _ = await ww.waitFor("!!document.querySelector('[data-testid=project-pane]')")
        let staleCall = await js("return await window.webkit.messageHandlers.secrets.postMessage({call:'import_values',documentId:'old-page',projectId:p,env:'prod',entries:[{name:'X',value:'draft'}]})", ["p": Self.billing]) as? [String: Any]
        check("import.rejects-stale-document-before-write", J.bool(staleCall?["ok"]) == false && logged("import").count == beforeImports)

        let invalidEntries: [Any] = [[], [["name": "SAME", "value": "a"], ["name": "SAME", "value": "b"]],
            [["name": "INVALID-NAME", "value": "a"]], [["name": "__LOAD_SECRETS_PRIVATE", "value": "a"]],
            [["name": "A", "value": NSNull()]], [["name": "A", "value": "a\u{0}b"]],
            [["name": "A", "value": String(repeating: "é", count: 524_289)]],
            (0...ImportFile.maxEntries).map { ["name": "A\($0)", "value": ""] }]
        var refusedEntries = true
        for entries in invalidEntries {
            let result = await call(["call": "import_values", "projectId": Self.billing, "env": "prod", "entries": entries])
            refusedEntries = refusedEntries && J.bool(result["ok"]) == false
        }
        check("import.validates-entire-batch-before-write", refusedEntries && logged("import").count == beforeImports,
              ["emptyDuplicatesInvalidNamesWrongTypesNulSizeCount": refusedEntries])

        let body: [String: Any] = ["call": "import_values", "projectId": Self.billing, "env": "prod", "entries": [
            ["name": "INVOICE_API_KEY", "value": "  imported\nsecret  "], ["name": "IMPORT_EMPTY", "value": ""], ["name": "IMPORT_NEW", "value": "fresh"]]]
        setMode("inline-save-error")
        let failed = await call(body)
        setMode("normal")
        let afterFailure = await call(["call": "request", "body": ["type": "list"]])
        let failedProjects = (afterFailure["response"] as? [String: Any])?["projects"] as? [[String: Any]] ?? []
        let failedEntries = failedProjects.first { $0["id"] as? String == Self.billing }?["entries"] as? [[String: Any]] ?? []
        let nothingWritten = !failedEntries.contains { ($0["name"] as? String ?? "").hasPrefix("IMPORT_") }
        let beforeSuccessfulImport = logged("import").count
        let asksBeforeSave = canned.asks.count
        let imported = await call(body)
        let sent = logged("import").last ?? [:]
        let sentEntries = sent["entries"] as? [[String: Any]] ?? []
        let payloadExact = sentEntries.count == 3 && sentEntries[0]["value"] as? String == Data("  imported\nsecret  ".utf8).base64EncodedString()
            && sentEntries[1]["value"] as? String == "" && sentEntries[2]["value"] as? String == Data("fresh".utf8).base64EncodedString()
        let summary = (imported["response"] as? [String: Any])?["imported"] as? [String: Any]
        check("import.one-atomic-session-write", J.bool(failed["ok"]) == false && nothingWritten && J.bool(imported["ok"]) == true
              && logged("import").count == beforeSuccessfulImport + 1 && payloadExact && sent["auth"] == nil && sent["grant"] == nil
              && canned.asks.count == asksBeforeSave && (summary?["updated"] as? [String]) == ["INVOICE_API_KEY"]
              && (summary?["created"] as? [String]) == ["IMPORT_EMPTY", "IMPORT_NEW"],
              ["atomicFailure": nothingWritten, "oneWrite": logged("import").count == beforeSuccessfulImport + 1,
               "exactUTF8AndEmptyValue": payloadExact, "noApproval": canned.asks.count == asksBeforeSave])
        for name in ["IMPORT_EMPTY", "IMPORT_NEW"] {
            _ = await call(["call": "request", "body": ["type": "remove", "project": ["id": Self.billing], "env": "prod", "name": name]])
        }
        check("import.no-plaintext-in-recorded-replies", !bridge.replies.joined().contains("FAKE-IMPORTED-DRAFT")
              && !bridge.replies.joined().contains("imported\\nsecret"))
    }
}

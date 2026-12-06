import Foundation

// locket-helper: the native macOS side of locket, helper protocol 2 (ARCHITECTURE §12; v1 basics in
// docs/m2-design.md §3). One JSON object on stdin, one JSON line on stdout, exit 0 whenever a JSON line was written
// (errors and denials too).

enum Subcommand: String {
    case version
    case available
    case seCreate = "se-create"
    case seAgree = "se-agree"
    case testAgree = "test-agree"
    case watch
    case copy
    case peer
    case verifyAgent = "verify-agent"
    // Debug, never shown in usage, never show UI.
    case launcherCheck = "launcher-check"
    case consentPanelParent = "consent-panel-parent"
    case tokenPanelParent = "token-panel-parent"
    case panelSnapshot = "panel-snapshot"
    case debugDecision = "debug-decision"
    case debugReadPasteboard = "debug-read-pasteboard"
    case debugSession = "debug-session"
    case debugClassify = "debug-classify"
    case debugTrust = "debug-trust"
}

let usage = "usage: locket-helper <version|available|se-create|se-agree|test-agree|watch|copy|peer|verify-agent> < request.json"

// A vanished reader must turn into a failed write, not a silent SIGPIPE death.
signal(SIGPIPE, SIG_IGN)

let arguments = Array(CommandLine.arguments.dropFirst())
guard let name = arguments.first else {
    Diagnostics.log(usage)
    Output.finish(HelperError(.usage, "missing subcommand"))
}
if let mode = NodePeer.LaunchMode(rawValue: name) {
    PackagedLauncher.run(cli: mode == .cli, arguments: Array(arguments.dropFirst()))
}
guard arguments.count == 1 else {
    Output.finish(HelperError(.usage, "unexpected arguments after the subcommand; the request goes on stdin"))
}
guard let subcommand = Subcommand(rawValue: name) else {
    let shown = DisplayText.sanitize(name, maxCharacters: 40)
    Output.finish(HelperError(.unknownSubcommand, "unknown subcommand `\(shown)`"))
}

// The launcher check comes before anything else (§12.1): before the request is read, a key blob loaded or any UI.
switch subcommand {
case .seAgree:
    let launcher = LauncherCheck.run()
    if !launcher.ok {
        Output.finish(HelperError(.untrustedLauncher,
            "se-agree runs only for the locket agent of this installation: \(launcher.why ?? "refused")"))
    }
case .launcherCheck:
    let launcher = LauncherCheck.run()
    Output.finish(Response.launcher(ok: launcher.ok, why: launcher.why))
case .consentPanelParent, .tokenPanelParent:
    exit(ConsentPanelLauncher.trusted() ? 0 : 1)
default:
    break
}

let input: RequestInput
do {
    input = try RequestReader.read()
} catch let e as HelperError {
    Output.finish(e)
} catch {
    Output.finish(HelperError(.badRequest, "could not read the request"))
}

do {
    switch subcommand {
    case .version:
        _ = try RequestDecoder.decode(EmptyRequest.self, from: input)
        Output.finish(Response.version())
    case .available:
        _ = try RequestDecoder.decode(EmptyRequest.self, from: input)
        Output.finish(Probe.run())
    case .seCreate:
        _ = try RequestDecoder.decode(EmptyRequest.self, from: input)
        Output.finish(try SecureEnclaveKeys.create())
    case .seAgree:
        SEAgree.run(input)
    case .testAgree:
        Output.finish(try TestAgree.run(input))
    case .watch:
        Watch.run(input)
    case .copy:
        Copy.run(input)
    case .verifyAgent:
        Output.finish(try NodePeer.verifyAgent(input))
    case .peer:
        Output.finish(try PeerIdentity.run(input))
    case .launcherCheck, .consentPanelParent, .tokenPanelParent:
        Output.finish(HelperError(.internalError, "unreachable"))
    case .panelSnapshot:
        Output.finish(try PanelSnapshot.run(input))
    case .debugDecision:
        Output.finish(try DebugDecision.run(input))
    case .debugReadPasteboard:
        Output.finish(try DebugReadPasteboard.run(input))
    case .debugSession:
        Output.finish(try DebugSession.run(input))
    case .debugClassify:
        Output.finish(try DebugClassify.run(input))
    case .debugTrust:
        Output.finish(try DebugTrust.run(input))
    }
} catch let e as HelperError {
    Output.finish(e)
} catch {
    Output.finish(HelperError(.internalError, "unexpected \(type(of: error))"))
}

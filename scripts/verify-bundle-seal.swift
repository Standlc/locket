import Darwin

// Test driver for Installation.swift, compiled by the release verifier outside the app under test.
enum SigningTeam {
    static var team: String? { CommandLine.arguments.dropFirst().first }
}

@main
enum VerifyBundleSeal {
    static func main() {
        guard CommandLine.arguments.count == 3, let team = CodeSigning.team else { exit(64) }
        print(CodeSigning.bundleValid(CommandLine.arguments[2], team: team) ? "valid" : "invalid")
    }
}

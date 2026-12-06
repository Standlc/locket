import Foundation

/// Exercise the same sanitized, encoded presentation the release helper writes into Electron’s stdin.
@main
struct RunPresentationTest {
    static func main() throws {
        let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        guard let fixture = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              var panel = fixture["panel"] as? [String: Any] else { throw Failure.fixture }
        let prefix = String(repeating: "a", count: 16_360)
        let command = prefix + "\u{202e}argument-end"
        let names = (1...16).map { String(repeating: "N", count: 90) + "_\($0)" }
        panel["command"] = command
        panel["names"] = names
        panel["missing"] = ["UNCONFIGURED"]
        let raw = try JSONSerialization.data(withJSONObject: panel)
        let request = try JSONDecoder().decode(PanelRequest.self, from: raw)
        guard case .approval(let run) = try PanelModel(validating: request) else { throw Failure.fixture }

        let wire = try JSONEncoder().encode(RunPresentation(run))
        guard let shown = try JSONSerialization.jsonObject(with: wire) as? [String: Any],
              shown["command"] as? String == prefix + "\u{fffd}argument-end",
              shown["names"] as? [String] == names,
              shown["missing"] as? [String] == ["UNCONFIGURED"],
              let chain = shown["chain"] as? String, chain.contains("zsh"), chain.contains("iTerm2")
        else { throw Failure.incompletePresentation }
    }

    private enum Failure: Error { case fixture, incompletePresentation }
}

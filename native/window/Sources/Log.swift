import Foundation

/// JSON lines on stdout (events native/window/test.sh parses; LaunchServices sends them to /dev/null), diagnostics on
/// stderr. Nothing logged here ever carries a value, a passphrase or a token: events name request types, entry names
/// at most, and codes.
enum Log {
    static func json(_ object: Any) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]),
              let text = String(data: data, encoding: .utf8)
        else { return "\"<unserialisable \(type(of: object))>\"" }
        return text
    }

    static func line(_ object: [String: Any]) {
        FileHandle.standardOutput.write(Data((json(object) + "\n").utf8))
    }

    static func event(_ name: String, _ fields: [String: Any] = [:]) {
        var o = fields
        o["event"] = name
        line(o)
    }

    static func diag(_ text: String) {
        FileHandle.standardError.write(Data(("load-secrets-window: " + text + "\n").utf8))
    }

    /// JSON-safe copy of whatever WebKit handed back (NSNumber, NSString, NSDictionary, NSArray, NSNull).
    static func plain(_ value: Any?) -> Any {
        guard let value else { return NSNull() }
        if JSONSerialization.isValidJSONObject([value]) { return value }
        return String(describing: value)
    }
}

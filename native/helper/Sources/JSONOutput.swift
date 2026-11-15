import Foundation

/// A JSON value with ordered object keys, so every response line is written
/// with `"type"` first and with exactly the field names declared in `Key`.
indirect enum JSONValue {
    case string(String)
    case bool(Bool)
    case int(Int)
    case null
    case array([JSONValue])
    case object([(String, JSONValue)])

    /// Compact, single-line serialisation. Non-ASCII is written as raw UTF-8
    /// (valid JSON); quotes, backslashes and control characters are escaped.
    var serialized: String {
        var out = ""
        write(into: &out)
        return out
    }

    private func write(into out: inout String) {
        switch self {
        case .string(let s):
            JSONValue.writeString(s, into: &out)
        case .bool(let b):
            out += b ? "true" : "false"
        case .int(let i):
            out += String(i)
        case .null:
            out += "null"
        case .array(let items):
            out += "["
            for (i, item) in items.enumerated() {
                if i > 0 { out += "," }
                item.write(into: &out)
            }
            out += "]"
        case .object(let fields):
            out += "{"
            for (i, (key, value)) in fields.enumerated() {
                if i > 0 { out += "," }
                JSONValue.writeString(key, into: &out)
                out += ":"
                value.write(into: &out)
            }
            out += "}"
        }
    }

    private static func writeString(_ s: String, into out: inout String) {
        out += "\""
        for scalar in s.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{2028}": out += "\\u2028"
            case "\u{2029}": out += "\\u2029"
            default:
                if scalar.value < 0x20 || scalar.value == 0x7F {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        out += "\""
    }
}

/// Writes response lines to stdout (fd 1) with raw `write(2)`, so nothing is
/// buffered and a partial write is retried. SIGPIPE is ignored in `main`, so a
/// vanished reader shows up here as a failed write instead of a signal.
enum Output {
    /// Writes one JSON line. Returns false when stdout is gone.
    @discardableResult
    static func writeLine(_ value: JSONValue) -> Bool {
        let bytes = Array((value.serialized + "\n").utf8)
        return writeAll(fd: STDOUT_FILENO, bytes)
    }

    /// Writes a final response and exits. Exit status 0 means "a JSON response
    /// was written" (denials and errors included); 1 means it could not be.
    static func finish(_ value: JSONValue) -> Never {
        exit(writeLine(value) ? 0 : 1)
    }

    static func finish(_ error: HelperError) -> Never {
        finish(Response.error(error))
    }

    /// Replaces stdout with /dev/null after the final line of a process that
    /// keeps running (copy), so a parent waiting for EOF is released at once.
    static func detachStdout() {
        let fd = open("/dev/null", O_WRONLY)
        guard fd >= 0 else { close(STDOUT_FILENO); return }
        dup2(fd, STDOUT_FILENO)
        close(fd)
    }

    private static func writeAll(fd: Int32, _ bytes: [UInt8]) -> Bool {
        var offset = 0
        while offset < bytes.count {
            let n = bytes[offset...].withUnsafeBytes { buf in
                write(fd, buf.baseAddress, buf.count)
            }
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            offset += n
        }
        return true
    }
}

/// Diagnostics on stderr. Callers must never pass key material, secret values,
/// shared secrets or key blobs here: only codes, lengths and field names.
enum Diagnostics {
    static func log(_ message: String) {
        let line = "load-secrets-helper: \(message)\n"
        FileHandle.standardError.write(Data(line.utf8))
    }
}

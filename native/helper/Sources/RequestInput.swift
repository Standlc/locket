import Foundation

/// The request read from stdin: the bytes of the first top-level JSON value,
/// whether stdin already reached EOF while reading it, and the bytes that came
/// after the value in the same read (`watch` uses both: its `watch_pid` lines
/// may arrive in the same chunk as its `{}`).
struct RequestInput {
    let body: Data
    let reachedEOF: Bool
    var rest: Data = Data()
}

/// Reads exactly one JSON value from stdin without waiting for EOF, because
/// `watch` keeps stdin open after its `{}`. Objects and arrays are delimited
/// by bracket depth (string-aware); anything else ends at a newline or EOF and
/// is then rejected by the decoder. Empty input means `{}`.
enum RequestReader {
    static let maxBytes = 1 << 20

    static func read() throws -> RequestInput {
        // A human running `load-secrets-helper version` in a terminal should
        // not have to type `{}` and Ctrl-D.
        if isatty(STDIN_FILENO) == 1 {
            return RequestInput(body: Data("{}".utf8), reachedEOF: false)
        }

        var scanner = Scanner()
        var chunk = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let n = chunk.withUnsafeMutableBytes { Darwin.read(STDIN_FILENO, $0.baseAddress, $0.count) }
            if n < 0 {
                if errno == EINTR { continue }
                throw HelperError(.badRequest, "could not read the request from stdin (errno \(errno))")
            }
            if n == 0 {
                return RequestInput(body: scanner.bodyAtEOF(), reachedEOF: true)
            }
            if let (body, rest) = try scanner.feed(chunk[0..<n]) {
                return RequestInput(body: body, reachedEOF: false, rest: rest)
            }
        }
    }

    private struct Scanner {
        private var buffer: [UInt8] = []
        private var start: Int?
        private var structured = false
        private var depth = 0
        private var inString = false
        private var escaped = false

        /// Returns the complete value once its end has been seen, and the bytes after it.
        mutating func feed(_ bytes: ArraySlice<UInt8>) throws -> (Data, Data)? {
            let from = buffer.count
            buffer.append(contentsOf: bytes)
            if buffer.count > RequestReader.maxBytes {
                throw HelperError(.requestTooLarge, "request exceeds \(RequestReader.maxBytes) bytes")
            }
            var i = from
            while i < buffer.count {
                let b = buffer[i]
                if start == nil {
                    if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
                        i += 1
                        continue
                    }
                    start = i
                    structured = (b == UInt8(ascii: "{") || b == UInt8(ascii: "["))
                    if structured { depth = 1 }
                    i += 1
                    continue
                }
                if !structured {
                    if b == 0x0A, let s = start { return (Data(buffer[s..<i]), Data(buffer[(i + 1)...])) }
                    i += 1
                    continue
                }
                if inString {
                    if escaped {
                        escaped = false
                    } else if b == UInt8(ascii: "\\") {
                        escaped = true
                    } else if b == UInt8(ascii: "\"") {
                        inString = false
                    }
                } else if b == UInt8(ascii: "\"") {
                    inString = true
                } else if b == UInt8(ascii: "{") || b == UInt8(ascii: "[") {
                    depth += 1
                } else if b == UInt8(ascii: "}") || b == UInt8(ascii: "]") {
                    depth -= 1
                    if depth == 0, let s = start { return (Data(buffer[s...i]), Data(buffer[(i + 1)...])) }
                }
                i += 1
            }
            return nil
        }

        /// EOF before the value ended: hand over what there is (the decoder
        /// reports it as invalid), or `{}` when stdin was empty.
        func bodyAtEOF() -> Data {
            guard let s = start else { return Data("{}".utf8) }
            return Data(buffer[s...])
        }
    }
}

/// Decodes a request body into `T` and turns decoding failures into
/// `bad_request` errors that name the field but never echo its value.
enum RequestDecoder {
    static func decode<T: Decodable>(_ type: T.Type, from input: RequestInput) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: input.body)
        } catch let error as HelperError {
            throw error
        } catch let error as DecodingError {
            throw HelperError(.badRequest, describe(error))
        } catch {
            throw HelperError(.badRequest, "request is not valid JSON")
        }
    }

    private static func path(_ codingPath: [any CodingKey]) -> String {
        var s = ""
        for key in codingPath {
            if let i = key.intValue {
                s += "[\(i)]"
            } else {
                s += s.isEmpty ? key.stringValue : ".\(key.stringValue)"
            }
        }
        return s
    }

    private static func describe(_ error: DecodingError) -> String {
        switch error {
        case .keyNotFound(let key, let ctx):
            return "missing field `\(path(ctx.codingPath + [key]))`"
        case .valueNotFound(_, let ctx):
            return "field `\(path(ctx.codingPath))` must not be null"
        case .typeMismatch(let type, let ctx):
            if ctx.codingPath.isEmpty { return "request must be a JSON object" }
            return "field `\(path(ctx.codingPath))` has the wrong type (expected \(typeName(type)))"
        case .dataCorrupted(let ctx):
            if ctx.codingPath.isEmpty { return "request is not valid JSON" }
            return "field `\(path(ctx.codingPath))` is invalid"
        @unknown default:
            return "request could not be decoded"
        }
    }

    private static func typeName(_ type: Any.Type) -> String {
        switch type {
        case is String.Type: return "string"
        case is Bool.Type: return "boolean"
        case is Double.Type, is Int.Type: return "number"
        case is [String].Type: return "array of strings"
        default: return type is any Collection.Type ? "array" : "object"
        }
    }
}

/// Request with no fields (`version`, `available`, `se-create`, `watch`).
/// Any JSON object is accepted; unknown fields are ignored everywhere.
struct EmptyRequest: Decodable {
    private struct NoKeys: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    init(from decoder: any Decoder) throws {
        // Opening a keyed container is what rejects `[]`, `"x"`, `1`, `null`.
        _ = try decoder.container(keyedBy: NoKeys.self)
    }
}

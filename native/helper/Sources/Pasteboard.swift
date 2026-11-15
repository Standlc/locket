import AppKit

/// `copy`: concealed + transient pasteboard write for this Mac only, cleared
/// after `clear_after_s` if nobody wrote to the pasteboard in the meantime.
/// `.currentHostOnly` keeps Universal Clipboard from carrying the value to the
/// user's other devices (which ignore the concealed / transient markers and
/// would keep it past the timed clear).
enum Copy {
    static let maxValueBytes = 1 << 20
    static let maxClearAfter: Double = 3600
    static let concealedType = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
    static let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")

    struct Request: Decodable {
        let value: String
        let clearAfterS: Double
        /// Tests only: a private named pasteboard instead of the general one.
        let pasteboard: String?

        enum CodingKeys: String, CodingKey {
            case value
            case clearAfterS = "clear_after_s"
            case pasteboard
        }
    }

    @MainActor
    static func run(_ input: RequestInput) -> Never {
        let pasteboard: NSPasteboard
        let clearAfter: Double
        let text: String
        do {
            let req = try RequestDecoder.decode(Request.self, from: input)
            var bytes = try Field.base64(req.value, field: "value", maxLength: maxValueBytes)
            defer { bytes.resetBytes(in: 0..<bytes.count) }
            guard let decoded = String(data: bytes, encoding: .utf8) else {
                throw HelperError(.badUTF8, "`value` is not UTF-8 text")
            }
            text = decoded
            clearAfter = try Field.seconds(req.clearAfterS, field: "clear_after_s", default: 0, max: maxClearAfter)
            pasteboard = try NamedPasteboard.resolve(req.pasteboard, field: "pasteboard", allowGeneral: true)
        } catch let e as HelperError {
            Output.finish(e)
        } catch {
            Output.finish(HelperError(.internalError, "unexpected error"))
        }

        // Clears the pasteboard like clearContents(), and marks the new contents
        // as local to this Mac. No declareTypes afterwards: it would clear the
        // contents again, without the option.
        pasteboard.prepareForNewContents(with: .currentHostOnly)
        let wrote = pasteboard.setString(text, forType: .string)
            && pasteboard.setData(Data(), forType: concealedType)
            && pasteboard.setData(Data(), forType: transientType)
        guard wrote else {
            Output.finish(HelperError(.pasteboardFailed, "the pasteboard refused the write"))
        }
        let pending = PendingClear(pasteboard: pasteboard, changeCount: pasteboard.changeCount)

        // The process outlives the CLI that spawned it: a closed terminal
        // (SIGHUP) must not prevent the clear; SIGTERM / SIGINT clear early.
        signal(SIGHUP, SIG_IGN)
        var signalSources: [any DispatchSourceSignal] = []
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { pending.clearAndExit() } }
            source.resume()
            signalSources.append(source)
        }

        guard Output.writeLine(Response.ok()) else {
            // Nobody will ever know the value is there: take it back now.
            pending.clearAndExit()
            exit(1)
        }
        Output.detachStdout()

        DispatchQueue.main.asyncAfter(deadline: .now() + clearAfter) {
            MainActor.assumeIsolated { pending.clearAndExit() }
        }
        MainLoop.runForever(keepingAlive: [pending] + signalSources.map { $0 as AnyObject })
    }
}

/// Clears the pasteboard only if its change count is still the one our write
/// produced, i.e. nobody copied anything since; then exits.
@MainActor
private final class PendingClear {
    private let pasteboard: NSPasteboard
    private let changeCount: Int

    init(pasteboard: NSPasteboard, changeCount: Int) {
        self.pasteboard = pasteboard
        self.changeCount = changeCount
    }

    func clearAndExit() {
        if pasteboard.changeCount == changeCount {
            pasteboard.clearContents()
        }
        exit(0)
    }
}

/// `debug-read-pasteboard` (hidden, for test.sh): reads back a private named
/// pasteboard. It refuses the general and other system pasteboards.
enum DebugReadPasteboard {
    struct Request: Decodable {
        let pasteboard: String
        let release: Bool?
    }

    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let pb = try NamedPasteboard.resolve(req.pasteboard, field: "pasteboard", allowGeneral: false)
        let types = (pb.types ?? []).map(\.rawValue)
        let value = pb.string(forType: .string).map { Data($0.utf8) }
        let response = Response.pasteboard(value: value, types: types, changeCount: pb.changeCount)
        if req.release == true { pb.releaseGlobally() }
        return response
    }
}

enum NamedPasteboard {
    /// System pasteboards are all named "Apple CFPasteboard <kind>".
    static let systemPrefix = "Apple "

    static func resolve(_ name: String?, field: String, allowGeneral: Bool) throws -> NSPasteboard {
        guard let name else {
            guard allowGeneral else { throw HelperError(.badRequest, "`\(field)` is required") }
            return .general
        }
        guard !name.isEmpty, name.count <= 128,
              name.unicodeScalars.allSatisfy({ $0.isASCII && $0.value >= 0x20 && $0.value < 0x7F }) else {
            throw HelperError(.badRequest, "`\(field)` must be 1-128 printable ASCII characters")
        }
        guard !name.hasPrefix(systemPrefix) else {
            throw HelperError(.badRequest, "`\(field)` must name a private pasteboard, not a system one")
        }
        return NSPasteboard(name: NSPasteboard.Name(name))
    }
}

import Darwin
import Foundation

/// `<home>/window.json` (ARCHITECTURE §15.3), written only by this host: `{"lastProjectId": string | null,
/// "agentCommand": string[]}`. 0600, temp + fsync + rename. Never holds a value, a passphrase or a token.
struct WindowState: Equatable {
    var lastProjectId: String?
    var agentCommand: [String]

    static let maxIdChars = 128
    static let maxArgChars = 4096
    static let maxArgs = 8

    static func validCommand(_ v: Any?) -> [String]? {
        guard let a = v as? [Any], !a.isEmpty, a.count <= maxArgs else { return nil }
        var out: [String] = []
        for x in a {
            guard let s = J.string(x, max: maxArgChars), !s.isEmpty, !s.contains("\u{0}") else { return nil }
            out.append(s)
        }
        return out
    }

    static func validId(_ v: Any?) -> String? {
        guard let s = J.string(v, max: maxIdChars), !s.isEmpty,
              s.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_" })
        else { return nil }
        return s
    }

    static func load(_ path: String) -> WindowState {
        guard let data = FileManager.default.contents(atPath: path), data.count <= 64 * 1024, let o = J.parse(data) else {
            return WindowState(lastProjectId: nil, agentCommand: [])
        }
        return WindowState(lastProjectId: validId(o["lastProjectId"]), agentCommand: validCommand(o["agentCommand"]) ?? [])
    }

    func save(_ path: String) throws {
        let object: [String: Any] = ["lastProjectId": lastProjectId as Any? ?? NSNull(), "agentCommand": agentCommand]
        guard var data = J.encode(object) else { throw SocketError(op: "window.json encode", code: EINVAL) }
        data.append(0x0A)
        let tmp = path + ".tmp-\(getpid())"
        let fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw SocketError(op: "open window.json", code: errno) }
        do {
            fchmod(fd, 0o600)
            try UnixSocket.writeAll(fd, data)
            guard fsync(fd) == 0 else { throw SocketError(op: "fsync window.json", code: errno) }
            close(fd)
        } catch {
            close(fd)
            unlink(tmp)
            throw error
        }
        guard rename(tmp, path) == 0 else {
            let e = errno
            unlink(tmp)
            throw SocketError(op: "rename window.json", code: e)
        }
    }
}

import Darwin
import Foundation

/// Reads only the file explicitly selected in NSOpenPanel. Its plaintext is a new user draft, never vault data.
/// No paths or contents are included in errors. File data stays bounded even if the file grows after fstat.
enum ImportFile {
    static let maxBytes = 1024 * 1024
    static let maxEntries = 1000
    struct Draft: Sendable { let name: String; let text: String }
    struct Failure: Error, Sendable { let message: String }

    static func read(_ path: String, protectedHomes: [String]) throws -> Draft {
        guard path.hasPrefix("/"), !path.contains("\u{0}"), let resolved = HomePaths.realPath(path) else {
            throw Failure(message: "The selected file could not be read.")
        }
        let homes = protectedHomes.map { (HomePaths.realPath($0) ?? $0).trimmingCharacters(in: CharacterSet(charactersIn: "/")) }
        func isPrivate(_ candidate: String) -> Bool {
            homes.contains { candidate == "/" + $0 || candidate.hasPrefix("/" + $0 + "/") }
        }
        guard !isPrivate(resolved) else { throw Failure(message: "Choose a .env file outside the app’s private data folder.") }
        let fd = Darwin.open(resolved, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw Failure(message: "The selected file could not be read.") }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            throw Failure(message: "Choose a regular .env file.")
        }
        var actualPath = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        guard fcntl(fd, F_GETPATH, &actualPath) == 0,
              !isPrivate(String(decoding: actualPath.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)) else {
            throw Failure(message: "Choose a .env file outside the app’s private data folder.")
        }
        // A hard link could otherwise move an app-private file outside its protected directory.
        guard info.st_nlink == 1 else { throw Failure(message: "Choose a .env file that is not a hard link.") }
        guard info.st_size >= 0, info.st_size <= maxBytes else { throw Failure(message: "The import file is larger than 1 MiB.") }
        var data = Data()
        defer { data.zero() }
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        defer { _ = buffer.withUnsafeMutableBytes { $0.initializeMemory(as: UInt8.self, repeating: 0) } }
        while true {
            let count = buffer.withUnsafeMutableBytes { raw in Darwin.read(fd, raw.baseAddress, min(raw.count, maxBytes + 1 - data.count)) }
            if count == 0 { break }
            if count < 0 {
                if errno == EINTR { continue }
                throw Failure(message: "The selected file could not be read.")
            }
            data.append(contentsOf: buffer.prefix(count))
            guard data.count <= maxBytes else { throw Failure(message: "The import file is larger than 1 MiB.") }
        }
        guard let text = String(data: data, encoding: .utf8), !text.contains("\u{0}") else {
            throw Failure(message: "Choose a UTF-8 .env text file.")
        }
        return Draft(name: URL(fileURLWithPath: path).lastPathComponent, text: text)
    }
}

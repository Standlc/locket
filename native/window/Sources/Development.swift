import Foundation
import WebKit

/// Vite is permitted only by an explicit flag on the dev bundle, with a non-default home.
/// The production scheme and bridge keep their original origin restrictions.
struct DevelopmentOrigin {
    let url: URL

    init?(_ raw: String) {
        guard let url = URL(string: raw), url.scheme == "http", url.host == "127.0.0.1",
              let port = url.port, (1...65535).contains(port), url.user == nil, url.password == nil,
              url.path == "/dev.html", url.query == nil, url.fragment == nil else { return nil }
        self.url = url
    }

    func contains(_ other: URL?) -> Bool {
        guard let other else { return false }
        return other.scheme == url.scheme && other.host == url.host && other.port == url.port
            && other.user == nil && other.password == nil
    }

    @MainActor func contains(_ origin: WKSecurityOrigin) -> Bool {
        origin.protocol == url.scheme && origin.host == url.host && origin.port == url.port
    }
}

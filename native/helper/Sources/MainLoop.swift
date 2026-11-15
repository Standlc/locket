import Foundation

enum MainLoop {
    /// Runs the main run loop until the process exits. A long repeating timer
    /// keeps the loop from returning (and spinning) when no other source is
    /// attached; the main dispatch queue is serviced by the same loop.
    /// `keepingAlive` holds objects (observers, dispatch sources, sessions)
    /// that must live as long as the process.
    static func runForever(keepingAlive objects: [AnyObject] = []) -> Never {
        let keepAlive = Timer(timeInterval: 86_400, repeats: true) { _ in }
        RunLoop.main.add(keepAlive, forMode: .default)
        while true {
            withExtendedLifetime(objects) {
                _ = RunLoop.main.run(mode: .default, before: .distantFuture)
            }
        }
    }
}

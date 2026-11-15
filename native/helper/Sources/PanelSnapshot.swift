import AppKit

/// `panel-snapshot` (debug, never shows UI): renders either panel's content view offscreen to a PNG for review, with
/// the same PanelForm the live panel uses. No window is ordered on screen and the app never activates.
///
/// Request: `{panel, out, appearance?: "light"|"dark", scale?: 1|2|3, state?}`. `state` (optional) shows the
/// controls as a person left them: `{duration?, custom_value?, custom_unit?, unticked?: [names]}`.
enum PanelSnapshot {
    struct Request: Decodable {
        let panel: PanelRequest
        let out: String
        let appearance: String?
        let scale: Double?
        let state: PanelStateRequest?
    }

    @MainActor
    static func run(_ input: RequestInput) throws -> JSONValue {
        let req = try RequestDecoder.decode(Request.self, from: input)
        let model = try PanelModel(validating: req.panel)
        let state = try model.state(applying: req.state)
        guard req.out.hasPrefix("/"), req.out.hasSuffix(".png") else {
            throw HelperError(.badRequest, "`out` must be an absolute path ending in .png")
        }
        let appearanceName: NSAppearance.Name
        switch req.appearance ?? "light" {
        case "light": appearanceName = .aqua
        case "dark": appearanceName = .darkAqua
        default: throw HelperError(.badRequest, "`appearance` must be \"light\" or \"dark\"")
        }
        let scale = req.scale ?? 2
        guard [1.0, 2.0, 3.0].contains(scale) else {
            throw HelperError(.badRequest, "`scale` must be 1, 2 or 3")
        }

        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        guard let appearance = NSAppearance(named: appearanceName) else {
            throw HelperError(.snapshotFailed, "appearance unavailable")
        }

        let form = PanelForm(model: model, state: state)
        let view = form.view
        view.appearance = appearance
        view.layoutSubtreeIfNeeded()
        let size = view.fittingSize
        view.frame = NSRect(origin: .zero, size: size)
        view.layoutSubtreeIfNeeded()

        let pixelsWide = Int((size.width * scale).rounded())
        let pixelsHigh = Int((size.height * scale).rounded())
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixelsWide,
            pixelsHigh: pixelsHigh,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            throw HelperError(.snapshotFailed, "could not allocate a \(pixelsWide)x\(pixelsHigh) bitmap")
        }
        rep.size = size
        appearance.performAsCurrentDrawingAppearance {
            view.cacheDisplay(in: view.bounds, to: rep)
        }
        guard let png = rep.representation(using: .png, properties: [:]) else {
            throw HelperError(.snapshotFailed, "PNG encoding failed")
        }
        do {
            try png.write(to: URL(fileURLWithPath: req.out), options: .atomic)
        } catch {
            throw HelperError(.snapshotFailed, "could not write \(req.out)")
        }
        return Response.snapshot(out: req.out, width: pixelsWide, height: pixelsHigh)
    }
}

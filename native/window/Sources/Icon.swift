import AppKit

/// `make-icon <out.png>`: the 1024 px master of AppIcon.icns (a padlock on a blue tile, drawn here; no symbol font).
/// native/window/build.sh --icon turns it into the committed native/window/AppIcon.icns.
@MainActor
func makeIcon(_ out: String) -> Never {
    let size = 1024
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                                     samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                     bytesPerRow: 0, bitsPerPixel: 0) else { fail("bitmap") }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSGraphicsContext.current?.imageInterpolation = .high

    // The tile, on the macOS icon grid (824 pt inside 1024, corner ~185), with a soft shadow.
    let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
    let tilePath = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor(calibratedWhite: 0, alpha: 0.28)
    shadow.shadowOffset = NSSize(width: 0, height: -12)
    shadow.shadowBlurRadius = 28
    shadow.set()
    NSColor(calibratedRed: 0.13, green: 0.30, blue: 0.78, alpha: 1).setFill()
    tilePath.fill()
    NSGraphicsContext.restoreGraphicsState()
    let top = NSColor(calibratedRed: 0.30, green: 0.56, blue: 0.98, alpha: 1)
    let bottom = NSColor(calibratedRed: 0.12, green: 0.27, blue: 0.72, alpha: 1)
    NSGradient(starting: bottom, ending: top)!.draw(in: tilePath, angle: 90)
    // A faint top highlight.
    let clear = NSColor(calibratedWhite: 1, alpha: 0)
    NSGradient(colors: [clear, clear, NSColor(calibratedWhite: 1, alpha: 0.14)], atLocations: [0, 0.45, 1],
               colorSpace: .genericRGB)!.draw(in: tilePath, angle: 90)

    // Padlock: shackle (a thick arc), body (rounded rect), keyhole cut out of the body.
    let white = NSColor(calibratedWhite: 1, alpha: 0.97)
    let shackle = NSBezierPath()
    let cx: CGFloat = 512
    shackle.move(to: NSPoint(x: cx - 140, y: 470))
    shackle.line(to: NSPoint(x: cx - 140, y: 600))
    shackle.appendArc(withCenter: NSPoint(x: cx, y: 600), radius: 140, startAngle: 180, endAngle: 0, clockwise: true)
    shackle.line(to: NSPoint(x: cx + 140, y: 470))
    shackle.lineWidth = 64
    shackle.lineCapStyle = .round
    white.setStroke()
    shackle.stroke()

    let body = NSBezierPath(roundedRect: NSRect(x: cx - 215, y: 250, width: 430, height: 300), xRadius: 62, yRadius: 62)
    let hole = NSBezierPath(ovalIn: NSRect(x: cx - 42, y: 405, width: 84, height: 84))
    let slot = NSBezierPath()
    slot.move(to: NSPoint(x: cx - 24, y: 420))
    slot.line(to: NSPoint(x: cx + 24, y: 420))
    slot.line(to: NSPoint(x: cx + 34, y: 318))
    slot.line(to: NSPoint(x: cx - 34, y: 318))
    slot.close()
    white.setFill()
    body.fill()
    // The keyhole shows the tile through the body (same gradient, clipped to the hole and its slot).
    for part in [hole, slot] {
        NSGraphicsContext.saveGraphicsState()
        part.addClip()
        NSGradient(starting: bottom, ending: top)!.draw(in: tilePath, angle: 90)
        NSGraphicsContext.restoreGraphicsState()
    }

    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { fail("png") }
    do { try png.write(to: URL(fileURLWithPath: out)) } catch { fail("\(error)") }
    exit(0)
}

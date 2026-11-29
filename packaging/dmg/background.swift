import AppKit

// Draw the Finder background at both pixel densities. Icon positions live in build.py.
let canvas = NSSize(width: 640, height: 360)
let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)

func color(_ rgb: UInt32, alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255,
            green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: alpha)
}

func centeredText(_ text: String, at y: CGFloat, size: CGFloat, weight: NSFont.Weight, ink: UInt32) {
    let label = NSAttributedString(string: text, attributes: [
        .font: NSFont.systemFont(ofSize: size, weight: weight),
        .foregroundColor: color(ink),
    ])
    let bounds = label.size()
    label.draw(at: NSPoint(x: (canvas.width - bounds.width) / 2, y: canvas.height - y - bounds.height))
}

func draw() {
    let frame = NSRect(origin: .zero, size: canvas)
    NSGradient(colors: [color(0xF8FAFF), color(0xECF2FF), color(0xDFE8FC)])!
        .draw(in: frame, angle: -56)

    // Fine arcs stay at the edges, clear of the live Finder icons and their names.
    color(0x7996D1, alpha: 0.18).setStroke()
    for center in [NSPoint(x: -56, y: -75), NSPoint(x: 705, y: 430)] {
        for radius in [CGFloat(146), 163, 180] {
            let curve = NSBezierPath(ovalIn: NSRect(x: center.x - radius, y: center.y - radius,
                                                    width: radius * 2, height: radius * 2))
            curve.lineWidth = 0.9
            curve.stroke()
        }
    }

    centeredText("Install Locket", at: 44, size: 40, weight: .bold, ink: 0x17294B)
    centeredText("Drag Locket into the Applications folder.", at: 105, size: 17, weight: .regular, ink: 0x425777)

    let arrow = NSBezierPath()
    let midY = canvas.height - 220
    arrow.move(to: NSPoint(x: 294, y: midY))
    arrow.line(to: NSPoint(x: 345, y: midY))
    arrow.move(to: NSPoint(x: 333, y: midY + 12))
    arrow.line(to: NSPoint(x: 345, y: midY))
    arrow.line(to: NSPoint(x: 333, y: midY - 12))
    arrow.lineWidth = 3.5
    arrow.lineCapStyle = .round
    arrow.lineJoinStyle = .round
    color(0x4572C6).setStroke()
    arrow.stroke()
}

for scale in [1, 2] {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(canvas.width) * scale,
                                  pixelsHigh: Int(canvas.height) * scale, bitsPerSample: 8,
                                  samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                  bytesPerRow: 0, bitsPerPixel: 0)!
    bitmap.size = canvas
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)!
    draw()
    NSGraphicsContext.restoreGraphicsState()
    let file = scale == 1 ? "background.tiff" : "background@2x.tiff"
    try bitmap.tiffRepresentation!.write(to: output.appendingPathComponent(file))
}

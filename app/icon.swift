// Draws the app's icon. Usage: icon <folder.iconset>
import AppKit

let folder = URL(filePath: CommandLine.arguments[1])

func draw(_ size: CGFloat) {
  let unit = size / 1024
  func rect(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat, radius: CGFloat, _ color: NSColor) {
    color.setFill()
    NSBezierPath(roundedRect: NSRect(x: x * unit, y: y * unit, width: width * unit, height: height * unit), xRadius: radius * unit, yRadius: radius * unit).fill()
  }
  let dark = NSColor(srgbRed: 0.13, green: 0.16, blue: 0.20, alpha: 1)
  let blue = NSColor(srgbRed: 0.53, green: 0.77, blue: 0.96, alpha: 1)
  let amber = NSColor(srgbRed: 0.96, green: 0.72, blue: 0.38, alpha: 1)
  rect(100, 100, 824, 824, radius: 185, dark)
  // Three sessions, the top one waiting for an answer.
  rect(230, 610, 564, 130, radius: 50, blue)
  rect(230, 447, 564, 130, radius: 50, blue.withAlphaComponent(0.45))
  rect(230, 284, 564, 130, radius: 50, blue.withAlphaComponent(0.25))
  rect(690, 636, 208, 208, radius: 104, dark)
  rect(714, 660, 160, 160, radius: 80, amber)
}

for points in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let pixels = points * scale
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    draw(CGFloat(pixels))
    let name = "icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"
    try bitmap.representation(using: .png, properties: [:])!.write(to: folder.appending(path: name))
  }
}

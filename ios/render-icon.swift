// Renders AppIcon.svg into the asset catalog, without an alpha channel as iOS requires.
import AppKit

let folder = URL(filePath: #filePath).deletingLastPathComponent()
let image = NSImage(contentsOf: folder.appending(path: "AppIcon.svg"))!
let context = CGContext(
    data: nil, width: 1024, height: 1024, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
image.draw(in: NSRect(x: 0, y: 0, width: 1024, height: 1024))
let png = NSBitmapImageRep(cgImage: context.makeImage()!).representation(using: .png, properties: [:])!
try png.write(to: folder.appending(path: "Wayterm/Assets.xcassets/AppIcon.appiconset/AppIcon.png"))

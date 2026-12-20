// Turns the portrait artwork (white rounded tile on a black square) into a
// full-bleed iOS app icon: crop to the tile, paint the black corners white,
// and write a 1024 icon plus a 180 preview. iOS applies its own corner mask.
//
// swift make-portrait-icon.swift <input.png> <icon-1024.png> <preview-180.png>
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count == 4,
      let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fatalError("usage: make-portrait-icon <input> <icon-1024> <preview-180>")
}

let w = image.width, h = image.height
let rgb = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: rgb,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fatalError("ctx") }
ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
let px = ctx.data!.bindMemory(to: UInt8.self, capacity: w * h * 4)

func isDark(_ x: Int, _ y: Int) -> Bool {
    let i = (y * w + x) * 4
    return Int(px[i]) + Int(px[i + 1]) + Int(px[i + 2]) < 90
}

func isNotWhite(_ x: Int, _ y: Int) -> Bool {
    let i = (y * w + x) * 4
    return Int(px[i]) + Int(px[i + 1]) + Int(px[i + 2]) < 726
}

// Tile bounds: first/last non-dark pixel along the middle row and column.
let midY = h / 2, midX = w / 2
let left = (0..<w).first { !isDark($0, midY) } ?? 0
let right = (0..<w).last { !isDark($0, midY) } ?? w - 1
let top = (0..<h).first { !isDark(midX, $0) } ?? 0
let bottom = (0..<h).last { !isDark(midX, $0) } ?? h - 1
let side = min(right - left, bottom - top) + 1
let cx = (left + right) / 2, cy = (top + bottom) / 2
let x0 = cx - side / 2, y0 = cy - side / 2
print("tile bounds x \(left)-\(right) y \(top)-\(bottom), square \(side)")

// The tile is an off-white; fill the corners with its colour, sampled just inside the tile edge.
let tileSample = ((midY * w) + left + 12) * 4
let fill = (px[tileSample], px[tileSample + 1], px[tileSample + 2])

// Paint dark pixels connected to the crop's corners white (flood fill from each corner).
var visited = [Bool](repeating: false, count: w * h)
for (sx, sy) in [(x0, y0), (x0 + side - 1, y0), (x0, y0 + side - 1), (x0 + side - 1, y0 + side - 1)] {
    var stack = [(sx, sy)]
    while let (x, y) = stack.popLast() {
        guard x >= x0, x < x0 + side, y >= y0, y < y0 + side else { continue }
        let k = y * w + x
        // Fill through dark and anti-aliased grey pixels until the white tile.
        if visited[k] || !isNotWhite(x, y) { continue }
        visited[k] = true
        let i = k * 4
        px[i] = fill.0; px[i + 1] = fill.1; px[i + 2] = fill.2; px[i + 3] = 255
        stack.append((x + 1, y)); stack.append((x - 1, y)); stack.append((x, y + 1)); stack.append((x, y - 1))
    }
}

guard let full = ctx.makeImage(),
      // CGImage origin is top-left for cropping.
      let cropped = full.cropping(to: CGRect(x: x0, y: y0, width: side, height: side)) else { fatalError("crop") }

func write(_ img: CGImage, size: Int, to path: String) {
    // Opaque RGB output: App Store icons must not have an alpha channel.
    guard let out = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4, space: rgb,
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { fatalError("out") }
    out.interpolationQuality = .high
    out.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    out.fill(CGRect(x: 0, y: 0, width: size, height: size))
    out.draw(img, in: CGRect(x: 0, y: 0, width: size, height: size))
    let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, out.makeImage()!, nil)
    CGImageDestinationFinalize(dest)
}
write(cropped, size: 1024, to: args[2])
write(cropped, size: 180, to: args[3])
print("wrote \(args[2]) and \(args[3])")

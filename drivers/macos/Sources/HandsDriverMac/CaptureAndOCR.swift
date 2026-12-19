import AppKit
import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

enum CaptureAndOCR {
    struct CapturedWindow {
        let cgImage: CGImage
        let logicalBounds: RectDTO
        let app: String?
        let windowId: Int?
        let backend: String
        let sckTimedOut: Bool
        let sckCircuitOpen: Bool
    }

    private static func isDisplayLockedOrOffConsole() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return false
        }
        if let locked = dict["CGSSessionScreenIsLocked"] as? Bool, locked {
            return true
        }
        if let onConsole = dict["kCGSSessionOnConsoleKey"] as? Bool, !onConsole {
            return true
        }
        return false
    }

    /// Captures a window or screen using in-memory Apple ScreenCaptureKit (zero disk IO, ~5x faster),
    /// with seamless fallback to `/usr/sbin/screencapture -l` if ScreenCaptureKit cannot grab the window.
    static func captureRaw(app: String?, windowId: Int?, maxWidth: Int = 0) throws -> CapturedWindow {
        try Permissions.requireScreenRecording()
        if isDisplayLockedOrOffConsole() {
            throw DriverError.windowNotVisible("Display is locked or session is off-console; capture skipped.")
        }

        var targetApp: String? = app
        var targetWid: Int? = windowId
        var logicalBounds: RectDTO

        if app != nil || windowId != nil {
            let win = try WindowManager.resolveWindow(app: app, pid: nil, windowId: windowId)
            targetApp = win.app
            if win.window_id <= 0 {
                throw DriverError.windowNotVisible(
                    "Application \"\(win.app)\" has no open window to capture. Call hands_focus_app(app: \"\(win.app)\") first."
                )
            }
            targetWid = win.window_id
            logicalBounds = win.bounds
        } else {
            let mainBounds = CGDisplayBounds(CGMainDisplayID())
            logicalBounds = RectDTO(
                x: Double(mainBounds.origin.x),
                y: Double(mainBounds.origin.y),
                width: Double(mainBounds.size.width),
                height: Double(mainBounds.size.height)
            )
        }

        // Fast path: in-memory ScreenCaptureKit (macOS 14+), GPU-downscaled directly when maxWidth > 0
        let sckAttempt = captureViaScreenCaptureKit(windowId: targetWid, logicalBounds: logicalBounds, maxWidth: maxWidth)
        if let scImage = sckAttempt.image {
            if let wid = targetWid, wid > 0, isBlankOrBlackImage(scImage) {
                let label = targetApp ?? "target app"
                throw DriverError.windowNotVisible(
                    "Window #\(wid) (\(label)) returned a blank/black frame (minimized, closed, or in another macOS Space). Call hands_focus_app(app: \"\(label)\") first to bring it on-screen, then retry with the returned window_id."
                )
            }
            if logicalBounds.width <= 0 || logicalBounds.height <= 0 {
                let mainBounds = CGDisplayBounds(CGMainDisplayID())
                logicalBounds = RectDTO(x: Double(mainBounds.origin.x), y: Double(mainBounds.origin.y), width: Double(mainBounds.size.width), height: Double(mainBounds.size.height))
            }
            return CapturedWindow(
                cgImage: scImage,
                logicalBounds: logicalBounds,
                app: targetApp,
                windowId: targetWid,
                backend: "screencapturekit",
                sckTimedOut: false,
                sckCircuitOpen: false
            )
        }

        // Fallback path: silent shadowless screencapture CLI with 6s timeout & eager in-memory load
        let tmpPath = NSTemporaryDirectory() + "agy-hands-\(UUID().uuidString).png"
        defer { try? FileManager.default.removeItem(atPath: tmpPath) }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        if let wid = targetWid, wid > 0 {
            proc.arguments = ["-l", "\(wid)", "-x", "-o", tmpPath]
        } else {
            proc.arguments = ["-x", tmpPath]
        }

        let exitSem = DispatchSemaphore(value: 0)
        proc.terminationHandler = { _ in exitSem.signal() }
        try proc.run()
        if exitSem.wait(timeout: .now() + 6.0) == .timedOut {
            proc.terminate()
            _ = exitSem.wait(timeout: .now() + 1.0)
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
            throw DriverError.windowNotVisible("macOS screencapture timed out after 6s (display may be sleeping).")
        }

        // Read PNG bytes eagerly into memory BEFORE defer removes tmpPath (CGDataProvider(filename:) is lazy).
        guard proc.terminationStatus == 0,
              let pngData = try? Data(contentsOf: URL(fileURLWithPath: tmpPath)),
              let dataProvider = CGDataProvider(data: pngData as CFData),
              let cgImage = CGImage(
                pngDataProviderSource: dataProvider,
                decode: nil,
                shouldInterpolate: true,
                intent: .defaultIntent
              )
        else {
            throw DriverError.internalError("Failed to capture screenshot via macOS screencapture (status=\(proc.terminationStatus)).")
        }

        if let wid = targetWid, wid > 0, isBlankOrBlackImage(cgImage) {
            let label = targetApp ?? "target app"
            throw DriverError.windowNotVisible(
                "Window #\(wid) (\(label)) returned a blank/black frame (minimized, closed, or in another macOS Space). Call hands_focus_app(app: \"\(label)\") first to bring it on-screen, then retry with the returned window_id."
            )
        }

        if logicalBounds.width <= 0 || logicalBounds.height <= 0 {
            let mainBounds = CGDisplayBounds(CGMainDisplayID())
            logicalBounds = RectDTO(
                x: Double(mainBounds.origin.x),
                y: Double(mainBounds.origin.y),
                width: Double(mainBounds.size.width),
                height: Double(mainBounds.size.height)
            )
        }

        return CapturedWindow(
            cgImage: cgImage,
            logicalBounds: logicalBounds,
            app: targetApp,
            windowId: targetWid,
            backend: "screencapture",
            sckTimedOut: sckAttempt.timedOut,
            sckCircuitOpen: sckAttempt.circuitOpen
        )
    }

    /// Thread-safe display backing scale lookup using CoreGraphics (safe from Task.detached).
    private static func backingScale(forCGRect rect: CGRect) -> CGFloat {
        var displayCount: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &displayCount)
        if displayCount > 0 {
            var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
            if CGGetActiveDisplayList(displayCount, &displays, &displayCount) == .success {
                let center = CGPoint(x: rect.midX, y: rect.midY)
                let chosen = displays.first(where: { CGDisplayBounds($0).contains(center) })
                    ?? displays.max(by: { a, b in
                        let ia = CGDisplayBounds(a).intersection(rect)
                        let ib = CGDisplayBounds(b).intersection(rect)
                        return (ia.width * ia.height) < (ib.width * ib.height)
                    })
                if let did = chosen {
                    let ptWidth = CGDisplayBounds(did).width
                    if ptWidth > 0, let mode = CGDisplayCopyDisplayMode(did) {
                        return max(1.0, CGFloat(mode.pixelWidth) / ptWidth)
                    }
                    if ptWidth > 0 {
                        return max(1.0, CGFloat(CGDisplayPixelsWide(did)) / ptWidth)
                    }
                }
            }
        }
        return 2.0
    }

    private static let sckStateLock = NSLock()
    private static var sckConsecutiveTimeouts = 0
    private static var sckBackoffSeconds: TimeInterval = 0
    private static var sckSkipUntilUptime: TimeInterval = 0
    private static var sckInFlight = false

    private static func tryBeginSckAttempt() -> (allowed: Bool, circuitOpen: Bool) {
        sckStateLock.lock()
        defer { sckStateLock.unlock() }
        let now = ProcessInfo.processInfo.systemUptime
        if sckInFlight {
            return (false, now < sckSkipUntilUptime)
        }
        if now < sckSkipUntilUptime {
            return (false, true)
        }
        sckInFlight = true
        return (true, false)
    }

    private static func markSckTaskFinished() {
        sckStateLock.lock()
        sckInFlight = false
        sckStateLock.unlock()
    }

    private static func recordSckOutcome(succeeded: Bool, timedOut: Bool) {
        sckStateLock.lock()
        defer { sckStateLock.unlock() }
        if succeeded {
            sckConsecutiveTimeouts = 0
            sckBackoffSeconds = 0
            sckSkipUntilUptime = 0
        } else if timedOut {
            sckConsecutiveTimeouts += 1
            if sckConsecutiveTimeouts >= 2 {
                // Exponential backoff: 30s -> 60s -> 120s -> 300s (prevents overnight 60s timeout storms)
                sckBackoffSeconds = sckBackoffSeconds <= 0 ? 30.0 : min(300.0, sckBackoffSeconds * 2.0)
                sckSkipUntilUptime = ProcessInfo.processInfo.systemUptime + sckBackoffSeconds
            }
        } else {
            // Non-timeout miss (e.g. transient window lookup miss): do not latch backoff
            sckConsecutiveTimeouts = 0
        }
    }

    static func isSckCircuitOpen() -> Bool {
        sckStateLock.lock()
        defer { sckStateLock.unlock() }
        return ProcessInfo.processInfo.systemUptime < sckSkipUntilUptime
    }

    private static func captureViaScreenCaptureKit(windowId: Int?, logicalBounds: RectDTO, maxWidth: Int = 0) -> (image: CGImage?, timedOut: Bool, circuitOpen: Bool) {
        guard #available(macOS 14.0, *) else { return (nil, false, false) }
        let gate = tryBeginSckAttempt()
        if !gate.allowed {
            return (nil, !gate.circuitOpen, gate.circuitOpen)
        }

        final class Box: @unchecked Sendable {
            var image: CGImage?
        }
        let box = Box()
        let sem = DispatchSemaphore(value: 0)

        let task = Task.detached {
            defer {
                markSckTaskFinished()
                sem.signal()
            }
            do {
                if Task.isCancelled { return }
                // Fast query skips desktop wallpaper/icon layers and off-Space windows first.
                var content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                if Task.isCancelled { return }
                let filter: SCContentFilter
                var targetWidth: Int
                var targetHeight: Int

                if let wid = windowId, wid > 0 {
                    var scWin = content.windows.first(where: { Int($0.windowID) == wid })
                    if scWin == nil {
                        content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                        if Task.isCancelled { return }
                        scWin = content.windows.first(where: { Int($0.windowID) == wid })
                    }
                    guard let matchedWin = scWin else {
                        return
                    }
                    filter = SCContentFilter(desktopIndependentWindow: matchedWin)
                    let scale = backingScale(forCGRect: matchedWin.frame)
                    targetWidth = max(1, Int((matchedWin.frame.width * scale).rounded()))
                    targetHeight = max(1, Int((matchedWin.frame.height * scale).rounded()))
                } else {
                    let mainId = CGMainDisplayID()
                    guard let display = content.displays.first(where: { $0.displayID == mainId }) ?? content.displays.first else { return }
                    filter = SCContentFilter(display: display, excludingWindows: [])
                    let scale = backingScale(forCGRect: CGDisplayBounds(display.displayID))
                    targetWidth = max(1, Int((Double(display.width) * Double(scale)).rounded()))
                    targetHeight = max(1, Int((Double(display.height) * Double(scale)).rounded()))
                }

                // Let ScreenCaptureKit downscale directly on GPU to save ~80-90% IOSurface RAM & CPU.
                if maxWidth > 0 && targetWidth > maxWidth {
                    let ratio = Double(maxWidth) / Double(targetWidth)
                    targetWidth = maxWidth
                    targetHeight = max(1, Int((Double(targetHeight) * ratio).rounded()))
                }
                // Scale proportionally into 3840x2400 so tall/5K displays are never letterboxed.
                let capScale = min(1.0, min(3840.0 / Double(max(1, targetWidth)), 2400.0 / Double(max(1, targetHeight))))
                if capScale < 1.0 {
                    targetWidth = max(1, Int((Double(targetWidth) * capScale).rounded()))
                    targetHeight = max(1, Int((Double(targetHeight) * capScale).rounded()))
                }

                let cfg = SCStreamConfiguration()
                cfg.width = targetWidth
                cfg.height = targetHeight
                cfg.pixelFormat = kCVPixelFormatType_32BGRA
                cfg.queueDepth = 1
                cfg.showsCursor = false
                cfg.scalesToFit = true
                if #available(macOS 14.2, *) {
                    cfg.ignoreShadowsSingleWindow = true
                }

                if Task.isCancelled { return }
                box.image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            } catch {
                // Fall back silently to screencapture CLI
            }
        }

        let waitResult = sem.wait(timeout: .now() + 1.8)
        if waitResult == .timedOut {
            task.cancel()
            recordSckOutcome(succeeded: false, timedOut: true)
            return (nil, true, false)
        }
        recordSckOutcome(succeeded: box.image != nil, timedOut: false)
        return (box.image, false, false)
    }

    private static func encodeImage(_ image: CGImage, isJpeg: Bool, quality: Double = 0.80) -> Data? {
        let out = NSMutableData()
        let uti = (isJpeg ? UTType.jpeg : UTType.png).identifier as CFString
        guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, uti, 1, nil) else {
            return nil
        }
        let opts: CFDictionary? = isJpeg
            ? [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
            : nil
        CGImageDestinationAddImage(dest, image, opts)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }

    static func screenshot(
        app: String?,
        windowId: Int?,
        maxWidth: Int,
        format: String,
        annotate: Bool,
        languages: [String]
    ) throws -> ScreenshotResultDTO {
        try autoreleasepool {
            // Keep full resolution only when annotate=true needs high-DPI Vision OCR;
            // otherwise GPU-downscale directly to maxWidth inside ScreenCaptureKit.
            let cap = try captureRaw(app: app, windowId: windowId, maxWidth: annotate ? 0 : maxWidth)
            var finalImage = resizeIfNeeded(cap.cgImage, maxWidth: maxWidth)
            let scaleX = cap.logicalBounds.width > 0 ? Double(finalImage.width) / cap.logicalBounds.width : 1.0
            let scaleY = cap.logicalBounds.height > 0 ? Double(finalImage.height) / cap.logicalBounds.height : 1.0

            var marks: [AnnotatedMarkDTO]? = nil
            if annotate {
                let collected = collectMarks(cap: cap, languages: languages)
                if !collected.isEmpty {
                    finalImage = renderSetOfMarks(
                        image: finalImage,
                        logicalBounds: cap.logicalBounds,
                        scaleX: scaleX,
                        scaleY: scaleY,
                        marks: collected
                    )
                }
                marks = collected
            }

            let isJpeg = format.lowercased() == "jpeg" || format.lowercased() == "jpg"
            guard let data = encodeImage(finalImage, isJpeg: isJpeg, quality: 0.80) else {
                throw DriverError.internalError("Failed to encode screenshot image.")
            }

            return ScreenshotResultDTO(
                mime_type: isJpeg ? "image/jpeg" : "image/png",
                data_base64: data.base64EncodedString(),
                width: finalImage.width,
                height: finalImage.height,
                logical_bounds: cap.logicalBounds,
                scale_x: scaleX,
                scale_y: scaleY,
                app: cap.app,
                window_id: cap.windowId,
                marks: marks,
                capture_backend: cap.backend,
                sck_timed_out: cap.sckTimedOut,
                sck_circuit_open: cap.sckCircuitOpen
            )
        }
    }

    static func ocr(
        app: String?,
        windowId: Int?,
        languages: [String]
    ) throws -> OcrResultDTO {
        let cap = try captureRaw(app: app, windowId: windowId)
        let lines = try recognizeText(cgImage: cap.cgImage, logicalBounds: cap.logicalBounds, languages: languages)
        return OcrResultDTO(
            app: cap.app,
            window_id: cap.windowId,
            lines: lines,
            capture_backend: cap.backend,
            sck_timed_out: cap.sckTimedOut,
            sck_circuit_open: cap.sckCircuitOpen
        )
    }

    private static func recognizeText(
        cgImage: CGImage,
        logicalBounds lb: RectDTO,
        languages: [String]
    ) throws -> [OcrLineDTO] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        if !languages.isEmpty {
            request.recognitionLanguages = languages
        }

        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        try handler.perform([request])

        let observations = request.results ?? []
        var lines: [OcrLineDTO] = []
        for obs in observations {
            guard let top = obs.topCandidates(1).first else { continue }
            let box = obs.boundingBox
            let x = lb.x + Double(box.minX) * lb.width
            let y = lb.y + (1.0 - Double(box.maxY)) * lb.height
            let w = Double(box.width) * lb.width
            let h = Double(box.height) * lb.height

            lines.append(OcrLineDTO(
                text: top.string,
                confidence: Double(top.confidence),
                bounds: RectDTO(x: x, y: y, width: w, height: h),
                center: PointDTO(x: (x + w / 2.0).rounded(), y: (y + h / 2.0).rounded())
            ))
        }

        // Bucket y coordinates by 8px to satisfy strict weak ordering (prevents Swift sort traps).
        lines.sort { a, b in
            let ay = Int((a.bounds.y / 8.0).rounded())
            let by = Int((b.bounds.y / 8.0).rounded())
            if ay != by {
                return ay < by
            }
            return a.bounds.x < b.bounds.x
        }
        return lines
    }

    private static func collectMarks(cap: CapturedWindow, languages: [String]) -> [AnnotatedMarkDTO] {
        var marks: [AnnotatedMarkDTO] = []
        var centers: [PointDTO] = []
        let lb = cap.logicalBounds

        func insideWindow(_ r: RectDTO) -> Bool {
            r.width >= 6 && r.height >= 6 &&
            r.x + r.width >= lb.x && r.x <= lb.x + lb.width &&
            r.y + r.height >= lb.y && r.y <= lb.y + lb.height
        }

        func isDuplicate(_ pt: PointDTO) -> Bool {
            centers.contains { hypot($0.x - pt.x, $0.y - pt.y) < 18.0 }
        }

        if Permissions.hasAccessibility(),
           let snap = try? AccessibilityEngine.takeSnapshot(
                app: cap.app,
                windowId: cap.windowId,
                maxDepth: 16,
                maxNodes: 80,
                includeMenubar: false
           ) {
            for node in snap.nodes where !node.is_secure && insideWindow(node.bounds) {
                let c = PointDTO(
                    x: (node.bounds.x + node.bounds.width / 2.0).rounded(),
                    y: (node.bounds.y + node.bounds.height / 2.0).rounded()
                )
                if isDuplicate(c) { continue }
                let idx = marks.count + 1
                marks.append(AnnotatedMarkDTO(
                    ref: "@m\(idx)",
                    index: idx,
                    source: "ax",
                    role: node.role,
                    label: node.label,
                    bounds: node.bounds,
                    center: c
                ))
                centers.append(c)
                if marks.count >= 60 { break }
            }
        }

        if marks.count < 80,
           let ocrLines = try? recognizeText(cgImage: cap.cgImage, logicalBounds: lb, languages: languages) {
            for line in ocrLines where insideWindow(line.bounds) {
                if isDuplicate(line.center) { continue }
                let idx = marks.count + 1
                marks.append(AnnotatedMarkDTO(
                    ref: "@m\(idx)",
                    index: idx,
                    source: "ocr",
                    role: "OCRText",
                    label: String(line.text.prefix(100)),
                    bounds: line.bounds,
                    center: line.center
                ))
                centers.append(line.center)
                if marks.count >= 80 { break }
            }
        }

        return marks
    }

    private static func renderSetOfMarks(
        image: CGImage,
        logicalBounds lb: RectDTO,
        scaleX: Double,
        scaleY: Double,
        marks: [AnnotatedMarkDTO]
    ) -> CGImage {
        let width = image.width
        let height = image.height

        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return image
        }

        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))

        let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: true)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = nsCtx
        ctx.translateBy(x: 0, y: CGFloat(height))
        ctx.scaleBy(x: 1, y: -1)

        let font = NSFont.boldSystemFont(ofSize: 11)
        let textAttrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.white
        ]

        for mark in marks {
            let rx = (mark.bounds.x - lb.x) * scaleX
            let ry = (mark.bounds.y - lb.y) * scaleY
            let rw = max(12.0, mark.bounds.width * scaleX)
            let rh = max(12.0, mark.bounds.height * scaleY)
            let boxRect = NSRect(x: rx, y: ry, width: rw, height: rh)

            let color = mark.source == "ax"
                ? NSColor(calibratedRed: 0.05, green: 0.58, blue: 0.92, alpha: 0.92)
                : NSColor(calibratedRed: 0.92, green: 0.52, blue: 0.06, alpha: 0.92)

            color.withAlphaComponent(0.75).setStroke()
            let border = NSBezierPath(roundedRect: boxRect, xRadius: 3, yRadius: 3)
            border.lineWidth = 1.5
            border.stroke()

            let tag = "\(mark.index)" as NSString
            let textSize = tag.size(withAttributes: textAttrs)
            let pillW = max(16.0, textSize.width + 8.0)
            let pillH = max(15.0, textSize.height + 2.0)
            let pillX = max(2.0, min(Double(width) - pillW - 2.0, rx))
            let pillY = max(2.0, min(Double(height) - pillH - 2.0, ry - 2.0))
            let pillRect = NSRect(x: pillX, y: pillY, width: pillW, height: pillH)

            color.setFill()
            NSBezierPath(roundedRect: pillRect, xRadius: 4, yRadius: 4).fill()

            let textPt = NSPoint(
                x: pillX + (pillW - textSize.width) / 2.0,
                y: pillY + (pillH - textSize.height) / 2.0
            )
            tag.draw(at: textPt, withAttributes: textAttrs)
        }

        NSGraphicsContext.restoreGraphicsState()
        return ctx.makeImage() ?? image
    }

    private static func resizeIfNeeded(_ image: CGImage, maxWidth: Int) -> CGImage {
        guard maxWidth > 0, image.width > maxWidth else { return image }
        let ratio = Double(maxWidth) / Double(image.width)
        let newWidth = maxWidth
        let newHeight = max(1, Int((Double(image.height) * ratio).rounded()))

        guard let ctx = CGContext(
            data: nil,
            width: newWidth,
            height: newHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return image
        }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: newWidth, height: newHeight))
        return ctx.makeImage() ?? image
    }

    private static func isBlankOrBlackImage(_ image: CGImage) -> Bool {
        let side = 16
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        guard let ctx = CGContext(
            data: &pixels,
            width: side,
            height: side,
            bitsPerComponent: 8,
            bytesPerRow: side * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return false
        }
        ctx.interpolationQuality = .low
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))

        var nonBlankCount = 0
        for i in stride(from: 0, to: pixels.count, by: 4) {
            let r = Int(pixels[i])
            let g = Int(pixels[i + 1])
            let b = Int(pixels[i + 2])
            let a = Int(pixels[i + 3])
            if a > 10 && (r + g + b) > 12 {
                nonBlankCount += 1
                if nonBlankCount >= 3 { return false }
            }
        }
        return true
    }
}

import AppKit
import CoreGraphics
import Foundation

final class SafetyGuard {
    static let shared = SafetyGuard()
    /// Magic tag stamped on CGEvent.eventSourceUserData for all driver-synthesized pointer events.
    static let syntheticEventTag: Int64 = 0x4147484E // "AGHN"

    private let lock = NSLock()
    private var emergencyStopped = false
    private var hudVisible = false
    private var allowMouseYield = true
    private var syntheticSuppressUntil: Date = .distantPast
    private var syntheticEscSuppressUntil: Date = .distantPast
    private var lastObservedRealPoint: CGPoint?
    private var realMoveWindowStart: Date = .distantPast
    private var realMoveAccumDist: Double = 0
    private var realMoveEvents: Int = 0
    private var keyMonitor: Any?
    private var mouseMonitor: Any?

    private init() {}

    /// Installs global Esc & (when foreground input is active) human-takeover mouse monitors
    /// ONLY while automation HUD is active.
    /// During pure background zero-focus delivery (`allowMouseYield == false`), the Esc stop
    /// monitor stays active while the mouse monitor is uninstalled so the user can freely move
    /// their mouse and work in foreground apps without false emergency stops.
    private func installMonitorsOnMainThreadLocked(installMouseMonitor: Bool) {
        if keyMonitor == nil {
            keyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
                if event.keyCode == 53 { // Escape key
                    if let cg = event.cgEvent,
                       cg.getIntegerValueField(.eventSourceUserData) == SafetyGuard.syntheticEventTag {
                        return
                    }
                    if self?.isSyntheticEscSuppressed() == true {
                        return
                    }
                    self?.triggerEmergencyStop(reason: "Esc pressed by user")
                }
            }
        }

        if !installMouseMonitor {
            if let mm = mouseMonitor {
                NSEvent.removeMonitor(mm)
                mouseMonitor = nil
            }
            return
        }

        if mouseMonitor == nil {
            mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] event in
                guard let self = self else { return }
                // Fast check before touching CGEvent / allocating anything
                self.lock.lock()
                let active = self.hudVisible && self.allowMouseYield
                self.lock.unlock()
                if !active { return }

                if let cg = event.cgEvent,
                   cg.getIntegerValueField(.eventSourceUserData) == SafetyGuard.syntheticEventTag {
                    return
                }

                let now = Date()
                // Use Cocoa NSEvent.mouseLocation (pure struct, zero CGEvent allocation)
                let actual = NSEvent.mouseLocation

                var shouldStop = false
                self.lock.lock()
                if !self.hudVisible || now < self.syntheticSuppressUntil {
                    self.lastObservedRealPoint = nil
                    self.realMoveAccumDist = 0
                    self.realMoveEvents = 0
                } else if let prev = self.lastObservedRealPoint,
                          now.timeIntervalSince(self.realMoveWindowStart) <= 0.7 {
                    let step = hypot(actual.x - prev.x, actual.y - prev.y)
                    // Ignore micro-jitter (<4px) and sudden teleport artifacts; require deliberate human sweep.
                    if step >= 4 && step < 1200 {
                        self.realMoveAccumDist += step
                        self.realMoveEvents += 1
                        self.lastObservedRealPoint = actual
                        if self.realMoveAccumDist > 240 && self.realMoveEvents >= 2 {
                            shouldStop = true
                        }
                    }
                } else {
                    // Establish baseline on first real move after automation warp (never compare to stale warp point).
                    self.lastObservedRealPoint = actual
                    self.realMoveWindowStart = now
                    self.realMoveAccumDist = 0
                    self.realMoveEvents = 0
                }
                self.lock.unlock()

                if shouldStop {
                    self.triggerEmergencyStop(reason: "User moved mouse away (human takeover)")
                }
            }
        }
    }

    private func removeMonitorsOnMainThreadLocked() {
        if let km = keyMonitor {
            NSEvent.removeMonitor(km)
            keyMonitor = nil
        }
        if let mm = mouseMonitor {
            NSEvent.removeMonitor(mm)
            mouseMonitor = nil
        }
    }

    func setHudVisible(_ visible: Bool, allowMouseYield: Bool = true) {
        lock.lock()
        hudVisible = visible
        self.allowMouseYield = allowMouseYield
        lastObservedRealPoint = nil
        realMoveAccumDist = 0
        realMoveEvents = 0
        if visible {
            // Brief grace window when HUD activates so cursor resting in host app never false-triggers.
            syntheticSuppressUntil = max(syntheticSuppressUntil, Date().addingTimeInterval(0.35))
        }
        lock.unlock()

        let syncMonitors = {
            self.lock.lock()
            let curVisible = self.hudVisible
            let curMouse = self.allowMouseYield
            let curStopped = self.emergencyStopped
            self.lock.unlock()
            if curVisible && !curStopped {
                self.installMonitorsOnMainThreadLocked(installMouseMonitor: curMouse)
            } else {
                self.removeMonitorsOnMainThreadLocked()
            }
        }
        if Thread.isMainThread {
            syncMonitors()
        } else {
            DispatchQueue.main.async(execute: syncMonitors)
        }
    }

    func markSyntheticCursor(_ point: CGPoint, suppressDuration: TimeInterval = 0.45) {
        _ = point
        lock.lock()
        syntheticSuppressUntil = max(syntheticSuppressUntil, Date().addingTimeInterval(suppressDuration))
        lastObservedRealPoint = nil
        realMoveAccumDist = 0
        realMoveEvents = 0
        lock.unlock()
    }

    func markSyntheticEscape(suppressDuration: TimeInterval = 0.25) {
        lock.lock()
        syntheticEscSuppressUntil = max(syntheticEscSuppressUntil, Date().addingTimeInterval(suppressDuration))
        lock.unlock()
    }

    private func isSyntheticEscSuppressed() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return Date() < syntheticEscSuppressUntil
    }

    func triggerEmergencyStop(reason: String) {
        lock.lock()
        let shouldTrigger = hudVisible && !emergencyStopped
        if shouldTrigger {
            emergencyStopped = true
        }
        lock.unlock()

        if shouldTrigger {
            InputEngine.releaseAllModifiers()
            fputs("[antigravity-hands] Emergency stop: \(reason)\n", stderr)
            DispatchQueue.main.async {
                self.removeMonitorsOnMainThreadLocked()
                HudOverlayController.shared.flashStoppedAndHide(reason: reason)
            }
        }
    }

    func isStopped() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return emergencyStopped
    }

    func reset() {
        lock.lock()
        emergencyStopped = false
        lastObservedRealPoint = nil
        realMoveAccumDist = 0
        realMoveEvents = 0
        syntheticSuppressUntil = Date().addingTimeInterval(0.35)
        lock.unlock()
    }

    func checkNotStopped() throws {
        if isStopped() {
            throw DriverError.emergencyStop(
                "Automation halted by emergency stop (Esc or user mouse takeover). Call hands_status(reset_emergency_stop: true) after user approval to resume."
            )
        }
    }
}

private final class GlowBorderView: NSView {
    var borderColor: NSColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.92)

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()

        let insetRect = bounds.insetBy(dx: 5, dy: 5)
        let path = NSBezierPath(roundedRect: insetRect, xRadius: 12, yRadius: 12)

        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = borderColor.withAlphaComponent(0.70)
        shadow.shadowBlurRadius = 11
        shadow.shadowOffset = .zero
        shadow.set()

        borderColor.setStroke()
        path.lineWidth = 3.0
        path.stroke()
        NSGraphicsContext.restoreGraphicsState()
    }
}

private final class ClickPulseView: NSView {
    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()
        let ring = NSBezierPath(ovalIn: bounds.insetBy(dx: 3, dy: 3))
        NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.28).setFill()
        ring.fill()
        NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.95).setStroke()
        ring.lineWidth = 2.5
        ring.stroke()
    }
}

private final class StatusPillView: NSView {
    private let label = NSTextField(labelWithString: "")
    private let dot = NSView()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 0.90).cgColor
        layer?.cornerRadius = 17
        layer?.borderWidth = 1.2
        layer?.borderColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.70).cgColor

        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4.5
        dot.layer?.backgroundColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0).cgColor
        dot.frame = NSRect(x: 14, y: 12.5, width: 9, height: 9)
        addSubview(dot)

        label.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        label.textColor = .white
        label.lineBreakMode = .byTruncatingTail
        label.frame = NSRect(x: 31, y: 8, width: frameRect.width - 44, height: 18)
        addSubview(label)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not supported")
    }

    func update(status: String, state: String) {
        label.stringValue = "Antigravity Hands · \(status)"
        switch state {
        case "stopped":
            dot.layer?.backgroundColor = NSColor.systemRed.cgColor
            layer?.borderColor = NSColor.systemRed.withAlphaComponent(0.8).cgColor
        case "waiting":
            dot.layer?.backgroundColor = NSColor.systemOrange.cgColor
            layer?.borderColor = NSColor.systemOrange.withAlphaComponent(0.75).cgColor
        default:
            dot.layer?.backgroundColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0).cgColor
            layer?.borderColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.70).cgColor
        }
    }
}

final class HudOverlayController {
    static let shared = HudOverlayController()

    private var glowWindow: NSWindow?
    private var glowView: GlowBorderView?
    private var pillWindow: NSWindow?
    private var pillView: StatusPillView?
    private var pulseWindow: NSWindow?
    private var hideWorkItem: DispatchWorkItem?

    private init() {}

    /// Authoritative Quartz primary display height for CG (top-left) -> Cocoa (bottom-left) conversion
    /// across arbitrary multi-monitor arrangements (including negative X/Y secondary displays).
    private func primaryScreenHeight() -> CGFloat {
        let h = CGDisplayBounds(CGMainDisplayID()).height
        if h > 0 { return h }
        return NSScreen.screens.first?.frame.height ?? NSScreen.main?.frame.height ?? 900
    }

    private func screenFor(cgBounds: RectDTO?, primaryH: CGFloat) -> NSScreen? {
        if let b = cgBounds, b.width > 10, b.height > 10 {
            let centerPt = NSPoint(
                x: CGFloat(b.x + b.width / 2.0),
                y: primaryH - CGFloat(b.y + b.height / 2.0)
            )
            if let hit = NSScreen.screens.first(where: { $0.frame.contains(centerPt) }) {
                return hit
            }
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

    func show(bounds: RectDTO?, status: String, state: String, allowMouseYield: Bool = true) {
        hideWorkItem?.cancel()
        SafetyGuard.shared.setHudVisible(true, allowMouseYield: allowMouseYield)

        let primaryH = primaryScreenHeight()
        let pillScreen = screenFor(cgBounds: bounds, primaryH: primaryH)
        if let screen = pillScreen {
            let pillWidth: CGFloat = 410
            let pillHeight: CGFloat = 34
            let pillRect = NSRect(
                x: screen.frame.midX - pillWidth / 2,
                y: screen.visibleFrame.maxY - pillHeight - 12,
                width: pillWidth,
                height: pillHeight
            )

            if pillWindow == nil {
                let win = makeOverlayWindow(frame: pillRect)
                let view = StatusPillView(frame: NSRect(origin: .zero, size: pillRect.size))
                win.contentView = view
                pillWindow = win
                pillView = view
            } else {
                pillWindow?.setFrame(pillRect, display: false)
            }
            pillView?.update(status: status, state: state)
            pillWindow?.orderFrontRegardless()
        }

        if let b = bounds, b.width > 20, b.height > 20 {
            let cocoaY = primaryH - CGFloat(b.y + b.height)
            let frame = NSRect(x: CGFloat(b.x) - 5, y: cocoaY - 5, width: CGFloat(b.width) + 10, height: CGFloat(b.height) + 10)
            if glowWindow == nil {
                let win = makeOverlayWindow(frame: frame)
                let view = GlowBorderView(frame: NSRect(origin: .zero, size: frame.size))
                win.contentView = view
                glowWindow = win
                glowView = view
            } else {
                glowWindow?.setFrame(frame, display: true)
                glowView?.frame = NSRect(origin: .zero, size: frame.size)
                glowView?.needsDisplay = true
            }
            glowWindow?.orderFrontRegardless()
        } else {
            glowWindow?.orderOut(nil)
        }
    }

    func flashClick(x: Double, y: Double) {
        let primaryH = primaryScreenHeight()
        let size: CGFloat = 34
        let cocoaY = primaryH - CGFloat(y) - size / 2
        let frame = NSRect(x: CGFloat(x) - size / 2, y: cocoaY, width: size, height: size)

        if pulseWindow == nil {
            let win = makeOverlayWindow(frame: frame)
            win.contentView = ClickPulseView(frame: NSRect(origin: .zero, size: frame.size))
            pulseWindow = win
        } else {
            pulseWindow?.setFrame(frame, display: true)
        }
        pulseWindow?.orderFrontRegardless()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.24) { [weak self] in
            self?.pulseWindow?.orderOut(nil)
        }
    }

    func flashStoppedAndHide(reason: String) {
        glowWindow?.orderOut(nil)
        pulseWindow?.orderOut(nil)
        pillView?.update(status: "Stopped · \(reason)", state: "stopped")
        pillWindow?.orderFrontRegardless()

        hideWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.hide()
        }
        hideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.1, execute: work)
    }

    func hide() {
        hideWorkItem?.cancel()
        SafetyGuard.shared.setHudVisible(false)
        glowWindow?.orderOut(nil)
        pillWindow?.orderOut(nil)
        pulseWindow?.orderOut(nil)
    }

    private func makeOverlayWindow(frame: NSRect) -> NSWindow {
        let win = NSWindow(
            contentRect: frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = false
        win.ignoresMouseEvents = true
        win.level = .floating
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        // Invisible to macOS ScreenCaptureKit & screencapture
        win.sharingType = .none
        return win
    }
}

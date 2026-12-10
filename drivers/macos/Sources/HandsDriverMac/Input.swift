import AppKit
import CoreGraphics
import Darwin
import Foundation

struct BackgroundTarget {
    let pid: pid_t
    let windowId: Int?
    let windowFrame: CGRect?
}

/// Lazily resolves window-location & integer-field helpers so `CGEvent.postToPid`
/// delivers pixel-accurate background mouse & scroll events to BOTH AppKit/SwiftUI
/// and Chromium/Electron windows with 0px hardware cursor warp and 0 focus steal.
/// Falls back cleanly to public `CGEvent.setIntegerValueField` when optional symbols are absent.
private enum WindowEventBridge {
    typealias SetWinLocFn = @convention(c) (UnsafeMutableRawPointer, Double, Double) -> Void
    typealias SetIntFieldFn = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void

    private static let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
    private static let skyLight = dlopen(
        "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
        RTLD_LAZY | RTLD_GLOBAL
    )

    static let setWindowLocation: SetWinLocFn? = load("CGEventSetWindowLocation")
    static let setIntegerField: SetIntFieldFn? = load("SLEventSetIntegerValueField")

    private static func load<T>(_ name: String) -> T? {
        guard let sym = dlsym(rtldDefault, name) ?? (skyLight.flatMap { dlsym($0, name) }) else {
            return nil
        }
        return unsafeBitCast(sym, to: T.self)
    }

    static func clickGroupID() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1_000_000_000) & 0x7fff_ffff
    }

    @discardableResult
    static func stamp(
        _ event: CGEvent,
        target: BackgroundTarget,
        point: CGPoint,
        clickState: Int64? = nil,
        buttonNumber: Int64? = nil,
        clickGroupId: Int64? = nil
    ) -> Bool {
        let ptr = Unmanaged.passUnretained(event).toOpaque()
        var fields: [(UInt32, Int64)] = [(40, Int64(target.pid))]
        if let wid = target.windowId {
            fields.append((51, Int64(wid)))
            fields.append((91, Int64(wid)))
            fields.append((92, Int64(wid)))
        }
        if let cs = clickState {
            fields.append((1, cs))
            fields.append((7, 3))
        }
        if let btn = buttonNumber {
            fields.append((3, btn))
        }
        if let gid = clickGroupId {
            fields.append((58, gid))
        }

        for (field, value) in fields {
            if let setInt = setIntegerField {
                setInt(ptr, field, value)
            } else if let cf = CGEventField(rawValue: field) {
                event.setIntegerValueField(cf, value: value)
            }
        }

        if let frame = target.windowFrame, let setLoc = setWindowLocation {
            // Empirically verified on macOS across both AppKit/SwiftUI (Calculator/TextEdit)
            // and Chromium (Google Chrome): CGEventSetWindowLocation expects top-left
            // window-local coordinates (point.x - frame.origin.x, point.y - frame.origin.y).
            setLoc(ptr, point.x - frame.origin.x, point.y - frame.origin.y)
            return target.windowId != nil
        }
        return false
    }
}

enum InputEngine {
    static func resolveBackgroundTarget(
        background: Bool,
        pid: Int?,
        app: String?,
        windowId: Int?
    ) throws -> BackgroundTarget? {
        guard background else { return nil }

        if let resolved = try? WindowManager.resolveWindow(app: app, pid: pid, windowId: windowId),
           resolved.pid > 0 {
            let wid = resolved.window_id > 0 ? resolved.window_id : windowId
            let frame: CGRect? = (resolved.bounds.width > 0 && resolved.bounds.height > 0)
                ? CGRect(
                    x: resolved.bounds.x,
                    y: resolved.bounds.y,
                    width: resolved.bounds.width,
                    height: resolved.bounds.height
                )
                : nil
            return BackgroundTarget(pid: pid_t(resolved.pid), windowId: wid, windowFrame: frame)
        }

        if let directPid = pid, directPid > 0 {
            return BackgroundTarget(pid: pid_t(directPid), windowId: windowId, windowFrame: nil)
        }

        throw DriverError.windowNotFound(
            "Background zero-focus delivery requires a valid running pid, app, or window_id."
        )
    }

    static func click(
        x: Double,
        y: Double,
        button: String,
        clickCount: Int,
        restoreCursor: Bool,
        backgroundTarget: BackgroundTarget? = nil
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let point = CGPoint(x: x, y: y)
        let isRight = button.lowercased() == "right"
        let cgButton: CGMouseButton = isRight ? .right : .left
        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
        let count = max(1, clickCount)

        if let bg = backgroundTarget {
            let groupId = WindowEventBridge.clickGroupID()
            var usedWindowRouting = postBackgroundMouse(
                .mouseMoved,
                at: point,
                button: cgButton,
                clickState: 0,
                clickGroupId: groupId,
                target: bg
            )
            Thread.sleep(forTimeInterval: 0.012)

            for step in 1...count {
                try SafetyGuard.shared.checkNotStopped()
                let routedDown = postBackgroundMouse(
                    downType,
                    at: point,
                    button: cgButton,
                    clickState: Int64(step),
                    clickGroupId: groupId,
                    target: bg
                )
                Thread.sleep(forTimeInterval: 0.028)
                let routedUp = postBackgroundMouse(
                    upType,
                    at: point,
                    button: cgButton,
                    clickState: Int64(step),
                    clickGroupId: groupId,
                    target: bg
                )
                usedWindowRouting = usedWindowRouting && routedDown && routedUp
                if step < count {
                    Thread.sleep(forTimeInterval: 0.045)
                }
            }
            let delivery = usedWindowRouting ? "background_window_pid" : "background_pid"
            return SimpleOKDTO(
                ok: true,
                detail: "BG clicked (\(Int(x)), \(Int(y))) -> pid:\(bg.pid)\(bg.windowId.map { " #\($0)" } ?? "")",
                delivery: delivery
            )
        }

        let previousCursor = CGEvent(source: nil)?.location
        DispatchQueue.main.async {
            HudOverlayController.shared.flashClick(x: x, y: y)
        }
        moveHardwareCursor(to: point, button: cgButton)
        Thread.sleep(forTimeInterval: 0.025)

        for step in 1...count {
            try SafetyGuard.shared.checkNotStopped()
            SafetyGuard.shared.markSyntheticCursor(point)
            postMouse(downType, at: point, button: cgButton, clickState: Int64(step))
            Thread.sleep(forTimeInterval: 0.025)
            postMouse(upType, at: point, button: cgButton, clickState: Int64(step))
            if step < count {
                Thread.sleep(forTimeInterval: 0.04)
            }
        }

        if restoreCursor, let prev = previousCursor {
            moveHardwareCursor(to: prev, button: .left)
        }

        return SimpleOKDTO(ok: true, detail: "Clicked (\(Int(x)), \(Int(y)))", delivery: "foreground")
    }

    static func moveMouse(x: Double, y: Double) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()
        let pt = CGPoint(x: x, y: y)
        moveHardwareCursor(to: pt, button: .left)
        return SimpleOKDTO(ok: true, detail: "Moved to (\(Int(x)), \(Int(y)))", delivery: "foreground")
    }

    static func drag(
        x1: Double,
        y1: Double,
        x2: Double,
        y2: Double,
        durationMs: Int,
        backgroundTarget: BackgroundTarget? = nil
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let start = CGPoint(x: x1, y: y1)
        let end = CGPoint(x: x2, y: y2)
        let steps = max(8, min(40, durationMs / 15))
        let stepDelay = Double(max(60, durationMs)) / 1000.0 / Double(steps)

        if let bg = backgroundTarget {
            let groupId = WindowEventBridge.clickGroupID()
            _ = postBackgroundMouse(.mouseMoved, at: start, button: .left, clickState: 0, clickGroupId: groupId, target: bg)
            Thread.sleep(forTimeInterval: 0.012)
            let routed = postBackgroundMouse(.leftMouseDown, at: start, button: .left, clickState: 1, clickGroupId: groupId, target: bg)
            var released = false
            var completed = false
            defer {
                if !released {
                    let releasePt = completed ? end : start
                    _ = postBackgroundMouse(.leftMouseUp, at: releasePt, button: .left, clickState: 1, clickGroupId: groupId, target: bg)
                }
            }

            for i in 1...steps {
                try SafetyGuard.shared.checkNotStopped()
                let t = Double(i) / Double(steps)
                let cur = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
                _ = postBackgroundMouse(.leftMouseDragged, at: cur, button: .left, clickState: 1, clickGroupId: groupId, target: bg)
                Thread.sleep(forTimeInterval: stepDelay)
            }

            completed = true
            _ = postBackgroundMouse(.leftMouseUp, at: end, button: .left, clickState: 1, clickGroupId: groupId, target: bg)
            released = true
            return SimpleOKDTO(
                ok: true,
                detail: "BG dragged to (\(Int(x2)), \(Int(y2))) -> pid:\(bg.pid)",
                delivery: routed ? "background_window_pid" : "background_pid"
            )
        }

        moveHardwareCursor(to: start, button: .left)
        Thread.sleep(forTimeInterval: 0.02)
        postMouse(.leftMouseDown, at: start, button: .left, clickState: 1)

        var released = false
        var completed = false
        defer {
            if !released {
                let releasePt = completed ? end : start
                SafetyGuard.shared.markSyntheticCursor(releasePt)
                postMouse(.leftMouseUp, at: releasePt, button: .left, clickState: 1)
            }
        }

        for i in 1...steps {
            try SafetyGuard.shared.checkNotStopped()
            let t = Double(i) / Double(steps)
            let cur = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
            SafetyGuard.shared.markSyntheticCursor(cur)
            postMouse(.leftMouseDragged, at: cur, button: .left, clickState: 1)
            Thread.sleep(forTimeInterval: stepDelay)
        }

        completed = true
        SafetyGuard.shared.markSyntheticCursor(end)
        postMouse(.leftMouseUp, at: end, button: .left, clickState: 1)
        released = true
        return SimpleOKDTO(ok: true, detail: "Dragged to (\(Int(x2)), \(Int(y2)))", delivery: "foreground")
    }

    static func scroll(
        x: Double,
        y: Double,
        deltaX: Int,
        deltaY: Int,
        repeatCount: Int = 1,
        delayMs: Int = 35,
        backgroundTarget: BackgroundTarget? = nil
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let pt = CGPoint(x: x, y: y)
        let count = max(1, min(100, repeatCount))
        let delaySec = Double(max(10, min(1000, delayMs))) / 1000.0

        if let bg = backgroundTarget {
            let src = cleanEventSource()
            // Send a silent window-local hover event first (0px hardware cursor warp) so
            // AppKit/Chromium hit-testing routes subsequent scroll wheel events to (x, y).
            let routed = postBackgroundMouse(.mouseMoved, at: pt, button: .left, clickState: 0, clickGroupId: nil, target: bg)
            Thread.sleep(forTimeInterval: 0.012)

            for i in 0..<count {
                try SafetyGuard.shared.checkNotStopped()
                postBackgroundScrollGesture(
                    at: pt,
                    deltaX: deltaX,
                    deltaY: deltaY,
                    target: bg,
                    source: src
                )
                if i + 1 < count {
                    Thread.sleep(forTimeInterval: delaySec)
                }
            }
            let delivery = routed ? "background_window_pid" : "background_pid"
            return SimpleOKDTO(
                ok: true,
                detail: "BG scrolled (\(deltaX), \(deltaY)) x\(count) -> pid:\(bg.pid)",
                delivery: delivery
            )
        }

        // Foreground path: warp hardware pointer so scroll wheel targets the window under (x, y)
        moveHardwareCursor(to: pt, button: .left)
        Thread.sleep(forTimeInterval: 0.02)

        for i in 0..<count {
            try SafetyGuard.shared.checkNotStopped()
            SafetyGuard.shared.markSyntheticCursor(pt)
            if let event = CGEvent(
                scrollWheelEvent2Source: nil,
                units: .pixel,
                wheelCount: 2,
                wheel1: Int32(deltaY),
                wheel2: Int32(deltaX),
                wheel3: 0
            ) {
                event.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                event.post(tap: .cghidEventTap)
            }
            if i + 1 < count {
                Thread.sleep(forTimeInterval: delaySec)
            }
        }
        return SimpleOKDTO(
            ok: true,
            detail: "Scrolled (\(deltaX), \(deltaY)) x\(count)",
            delivery: "foreground"
        )
    }

    static func typeText(
        text: String,
        method: String,
        clearFirst: Bool,
        backgroundTarget: BackgroundTarget? = nil
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        if let bg = backgroundTarget, method != "clipboard" {
            if clearFirst {
                // Use responder document-navigation commands (Cmd+Up -> Cmd+Shift+Down -> Backspace)
                // instead of menu-bar Cmd+A: clears both single-line inputs and multi-line textareas
                // reliably in Chromium AND Cocoa without triggering menu activation / focus steal!
                _ = try hotkey(keys: ["cmd", "up"], backgroundTarget: bg)
                Thread.sleep(forTimeInterval: 0.03)
                _ = try hotkey(keys: ["cmd", "shift", "down"], backgroundTarget: bg)
                Thread.sleep(forTimeInterval: 0.03)
                _ = try pressKey(key: "backspace", modifiers: [], backgroundTarget: bg)
                Thread.sleep(forTimeInterval: 0.04)
            }

            let src = cleanEventSource()
            for char in text {
                try SafetyGuard.shared.checkNotStopped()
                if char == "\n" || char == "\r" {
                    postKey(36, flags: [], keyDown: true, targetPid: bg.pid, source: src)
                    Thread.sleep(forTimeInterval: 0.008)
                    postKey(36, flags: [], keyDown: false, targetPid: bg.pid, source: src)
                    Thread.sleep(forTimeInterval: 0.006)
                    continue
                }
                if char == "\t" {
                    postKey(48, flags: [], keyDown: true, targetPid: bg.pid, source: src)
                    Thread.sleep(forTimeInterval: 0.008)
                    postKey(48, flags: [], keyDown: false, targetPid: bg.pid, source: src)
                    Thread.sleep(forTimeInterval: 0.006)
                    continue
                }
                let units = Array(String(char).utf16)
                if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
                   let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                    down.flags = []
                    up.flags = []
                    down.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                    up.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                    units.withUnsafeBufferPointer { buf in
                        down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                        up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    }
                    down.postToPid(bg.pid)
                    Thread.sleep(forTimeInterval: 0.005)
                    up.postToPid(bg.pid)
                }
                Thread.sleep(forTimeInterval: 0.007)
            }

            return SimpleOKDTO(
                ok: true,
                detail: "BG typed \(text.count) chars via Unicode postToPid -> pid:\(bg.pid)",
                delivery: "background_pid"
            )
        }

        if clearFirst {
            _ = try hotkey(keys: ["cmd", "a"])
            Thread.sleep(forTimeInterval: 0.04)
            _ = try pressKey(key: "backspace", modifiers: [])
            Thread.sleep(forTimeInterval: 0.04)
        }

        let hasNonAscii = text.unicodeScalars.contains { !$0.isASCII || $0 == "\n" || $0 == "\r" }
        let useClipboard = method == "clipboard" || (method == "auto" && (hasNonAscii || text.count > 24))

        if useClipboard {
            try pasteViaLosslessClipboard(text)
            return SimpleOKDTO(
                ok: true,
                detail: "Typed \(text.count) chars via lossless clipboard",
                delivery: "foreground"
            )
        }

        for char in text {
            try SafetyGuard.shared.checkNotStopped()
            let units = Array(String(char).utf16)
            let src = cleanEventSource()
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
               let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                down.flags = []
                up.flags = []
                down.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                up.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                units.withUnsafeBufferPointer { buf in
                    down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                }
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
            }
            Thread.sleep(forTimeInterval: 0.008)
        }

        return SimpleOKDTO(
            ok: true,
            detail: "Typed \(text.count) chars via keystrokes",
            delivery: "foreground"
        )
    }

    static func pressKey(
        key: String,
        modifiers: [String],
        repeatCount: Int = 1,
        delayMs: Int = 35,
        backgroundTarget: BackgroundTarget? = nil
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        guard let code = keyCode(for: key) else {
            throw DriverError.unsupported("Unknown key name: \"\(key)\"")
        }

        let flags = modifierFlags(for: modifiers)
        let count = max(1, min(100, repeatCount))
        let delaySec = Double(max(15, min(1000, delayMs))) / 1000.0
        let src = cleanEventSource()

        for i in 0..<count {
            try SafetyGuard.shared.checkNotStopped()
            if code == 53 {
                // Prevent the driver's own Escape keystroke from tripping the global Esc emergency-stop monitor.
                SafetyGuard.shared.markSyntheticEscape(suppressDuration: 0.25)
            }
            if let bg = backgroundTarget {
                // Embed modifiers directly in keyDown/keyUp flags on postToPid.
                // Never post discrete flagsChanged to the global HID tap from the background path,
                // so the user's own foreground typing is never affected.
                postKey(code, flags: flags, keyDown: true, targetPid: bg.pid, source: src)
                Thread.sleep(forTimeInterval: 0.015)
                postKey(code, flags: flags, keyDown: false, targetPid: bg.pid, source: src)
            } else {
                postKey(code, flags: flags, keyDown: true, targetPid: nil, source: src)
                Thread.sleep(forTimeInterval: 0.015)
                postKey(code, flags: flags, keyDown: false, targetPid: nil, source: src)
                if !flags.isEmpty {
                    clearSyntheticModifiers(for: flags)
                }
            }
            if i + 1 < count {
                Thread.sleep(forTimeInterval: delaySec)
            }
        }

        if let bg = backgroundTarget {
            return SimpleOKDTO(
                ok: true,
                detail: "BG pressed \(key)\(count > 1 ? " x\(count)" : "") -> pid:\(bg.pid)",
                delivery: "background_pid"
            )
        }
        return SimpleOKDTO(
            ok: true,
            detail: "Pressed \(key)\(count > 1 ? " x\(count)" : "")",
            delivery: "foreground"
        )
    }

    static func hotkey(
        keys: [String],
        repeatCount: Int = 1,
        delayMs: Int = 40,
        backgroundTarget: BackgroundTarget? = nil
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()
        guard !keys.isEmpty else {
            throw DriverError.internalError("hotkey requires at least one key")
        }

        var mods: [String] = []
        var mainKey: String?
        for k in keys {
            let low = k.lowercased()
            if ["cmd", "command", "meta", "super", "ctrl", "control", "alt", "option", "shift"].contains(low) {
                mods.append(low)
            } else {
                mainKey = low
            }
        }

        guard let target = mainKey else {
            throw DriverError.unsupported("hotkey needs a non-modifier key: \(keys)")
        }

        return try pressKey(
            key: target,
            modifiers: mods,
            repeatCount: repeatCount,
            delayMs: delayMs,
            backgroundTarget: backgroundTarget
        )
    }

    static func releaseAllModifiers() {
        let modifierKeyCodes: [CGKeyCode] = [55, 54, 56, 60, 58, 61, 59, 62] // L/R Cmd, Shift, Opt, Ctrl
        let src = cleanEventSource()
        for code in modifierKeyCodes {
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
                ev.flags = []
                ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                ev.post(tap: .cghidEventTap)
            }
        }
    }

    /// Window-routed background mouse delivery via CGEvent + top-left window-local stamping -> postToPid.
    /// Zero hardware cursor movement (0px warp), zero foreground activation.
    @discardableResult
    private static func postBackgroundMouse(
        _ type: CGEventType,
        at point: CGPoint,
        button: CGMouseButton,
        clickState: Int64,
        clickGroupId: Int64?,
        target: BackgroundTarget
    ) -> Bool {
        let src = cleanEventSource()
        guard let ev = CGEvent(
            mouseEventSource: src,
            mouseType: type,
            mouseCursorPosition: point,
            mouseButton: button
        ) else {
            return false
        }
        ev.flags = []
        ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
        let btnNum: Int64 = button == .right ? 1 : (button == .center ? 2 : 0)
        let routed = WindowEventBridge.stamp(
            ev,
            target: target,
            point: point,
            clickState: clickState,
            buttonNumber: btnNum,
            clickGroupId: clickGroupId
        )
        ev.postToPid(target.pid)
        return routed
    }

    private static func postBackgroundScrollGesture(
        at point: CGPoint,
        deltaX: Int,
        deltaY: Int,
        target: BackgroundTarget,
        source: CGEventSource?
    ) {
        let stepCount = max(1, min(8, max(abs(deltaX), abs(deltaY)) / 40))
        var emittedX = 0
        var emittedY = 0

        func makeWheelEvent(wheelX: Int, wheelY: Int, phase: CGScrollPhase) -> CGEvent? {
            guard let ev = CGEvent(
                scrollWheelEvent2Source: source,
                units: .pixel,
                wheelCount: 2,
                wheel1: Int32(wheelY),
                wheel2: Int32(wheelX),
                wheel3: 0
            ) else { return nil }
            ev.location = point
            ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
            ev.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(wheelY))
            ev.setIntegerValueField(.scrollWheelEventPointDeltaAxis2, value: Int64(wheelX))
            ev.setIntegerValueField(.scrollWheelEventFixedPtDeltaAxis1, value: Int64(wheelY) * 65_536)
            ev.setIntegerValueField(.scrollWheelEventFixedPtDeltaAxis2, value: Int64(wheelX) * 65_536)
            ev.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(phase.rawValue))
            ev.setIntegerValueField(
                .scrollWheelEventMomentumPhase,
                value: Int64(CGMomentumScrollPhase.none.rawValue)
            )
            ev.setIntegerValueField(.scrollWheelEventScrollCount, value: 1)
            ev.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            WindowEventBridge.stamp(ev, target: target, point: point)
            return ev
        }

        for step in 1...stepCount {
            let targetX = Int((Double(deltaX) * Double(step) / Double(stepCount)).rounded())
            let targetY = Int((Double(deltaY) * Double(step) / Double(stepCount)).rounded())
            let stepX = targetX - emittedX
            let stepY = targetY - emittedY
            emittedX = targetX
            emittedY = targetY
            let phase: CGScrollPhase = step == 1 ? .began : .changed
            makeWheelEvent(wheelX: stepX, wheelY: stepY, phase: phase)?.postToPid(target.pid)
        }
        makeWheelEvent(wheelX: 0, wheelY: 0, phase: .ended)?.postToPid(target.pid)
    }

    private static func pasteViaLosslessClipboard(_ text: String) throws {
        var savedItems: [[NSPasteboard.PasteboardType: Data]] = []
        var expectedChangeCount = 0

        DispatchQueue.main.sync {
            let pb = NSPasteboard.general
            if let items = pb.pasteboardItems {
                for item in items {
                    var snapshot: [NSPasteboard.PasteboardType: Data] = [:]
                    for type in item.types {
                        if let data = item.data(forType: type) {
                            snapshot[type] = data
                        }
                    }
                    if !snapshot.isEmpty {
                        savedItems.append(snapshot)
                    }
                }
            }
            pb.clearContents()
            pb.setString(text, forType: .string)
            expectedChangeCount = pb.changeCount
        }

        // Allow macOS pboard daemon IPC to commit before Cmd+V, then give Chromium/Electron
        // renderer processes enough time (200ms) to consume the paste before restoring the old clipboard.
        Thread.sleep(forTimeInterval: 0.05)
        _ = try hotkey(keys: ["cmd", "v"])
        Thread.sleep(forTimeInterval: 0.20)

        DispatchQueue.main.sync {
            let pb = NSPasteboard.general
            guard pb.changeCount == expectedChangeCount else { return }
            pb.clearContents()
            if !savedItems.isEmpty {
                let restored = savedItems.map { dict -> NSPasteboardItem in
                    let item = NSPasteboardItem()
                    for (type, data) in dict {
                        item.setData(data, forType: type)
                    }
                    return item
                }
                pb.writeObjects(restored)
            }
        }
    }

    private static func cleanEventSource() -> CGEventSource? {
        CGEventSource(stateID: .privateState)
    }

    private static func clearSyntheticModifiers(for flags: CGEventFlags) {
        var codes: [CGKeyCode] = []
        if flags.contains(.maskCommand) { codes.append(55) }
        if flags.contains(.maskShift) { codes.append(56) }
        if flags.contains(.maskAlternate) { codes.append(58) }
        if flags.contains(.maskControl) { codes.append(59) }
        let src = cleanEventSource()
        for code in codes {
            if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
                ev.flags = []
                ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                ev.post(tap: .cghidEventTap)
            }
        }
        Thread.sleep(forTimeInterval: 0.01)
    }

    private static func moveHardwareCursor(to point: CGPoint, button: CGMouseButton) {
        SafetyGuard.shared.markSyntheticCursor(point)
        CGWarpMouseCursorPosition(point)
        CGAssociateMouseAndMouseCursorPosition(1)
        postMouse(.mouseMoved, at: point, button: button, clickState: 0)
    }

    private static func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64) {
        if let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) {
            ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
            if clickState > 0 {
                ev.setIntegerValueField(.mouseEventClickState, value: clickState)
            }
            ev.post(tap: .cghidEventTap)
        }
    }

    private static func postKey(
        _ code: CGKeyCode,
        flags: CGEventFlags,
        keyDown: Bool,
        targetPid: pid_t? = nil,
        source: CGEventSource? = nil
    ) {
        let src = source ?? cleanEventSource()
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: keyDown) {
            ev.flags = flags
            ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
            if let pid = targetPid {
                ev.postToPid(pid)
            } else {
                ev.post(tap: .cghidEventTap)
            }
        }
    }

    private static func modifierFlags(for mods: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for m in mods {
            switch m.lowercased() {
            case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
            case "ctrl", "control": flags.insert(.maskControl)
            case "alt", "option": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            default: break
            }
        }
        return flags
    }

    private static func keyCode(for key: String) -> CGKeyCode? {
        let map: [String: CGKeyCode] = [
            "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
            "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
            "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
            "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
            "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
            ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
            "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
            "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
            "f10": 109, "f12": 111, "home": 115, "pageup": 116, "forwarddelete": 117,
            "f4": 118, "end": 119, "f2": 120, "pagedown": 121, "f1": 122,
            "left": 123, "right": 124, "down": 125, "up": 126
        ]
        return map[key.lowercased()]
    }
}

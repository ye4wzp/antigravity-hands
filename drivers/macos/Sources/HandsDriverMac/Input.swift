import AppKit
import CoreGraphics
import Foundation

enum InputEngine {
    static func click(x: Double, y: Double, button: String, clickCount: Int, restoreCursor: Bool) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let previousCursor = CGEvent(source: nil)?.location
        let point = CGPoint(x: x, y: y)
        let isRight = button.lowercased() == "right"
        let cgButton: CGMouseButton = isRight ? .right : .left
        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp

        DispatchQueue.main.async {
            HudOverlayController.shared.flashClick(x: x, y: y)
        }
        moveHardwareCursor(to: point, button: cgButton)
        Thread.sleep(forTimeInterval: 0.025)

        for step in 1...max(1, clickCount) {
            try SafetyGuard.shared.checkNotStopped()
            SafetyGuard.shared.markSyntheticCursor(point)
            postMouse(downType, at: point, button: cgButton, clickState: Int64(step))
            Thread.sleep(forTimeInterval: 0.025)
            postMouse(upType, at: point, button: cgButton, clickState: Int64(step))
            if step < clickCount {
                Thread.sleep(forTimeInterval: 0.04)
            }
        }

        if restoreCursor, let prev = previousCursor {
            moveHardwareCursor(to: prev, button: .left)
        }

        return SimpleOKDTO(ok: true, detail: "Clicked (\(Int(x)), \(Int(y)))")
    }

    static func moveMouse(x: Double, y: Double) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()
        let pt = CGPoint(x: x, y: y)
        moveHardwareCursor(to: pt, button: .left)
        return SimpleOKDTO(ok: true, detail: "Moved to (\(Int(x)), \(Int(y)))")
    }

    static func drag(x1: Double, y1: Double, x2: Double, y2: Double, durationMs: Int) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let start = CGPoint(x: x1, y: y1)
        let end = CGPoint(x: x2, y: y2)
        let steps = max(8, min(40, durationMs / 15))
        let stepDelay = Double(max(60, durationMs)) / 1000.0 / Double(steps)

        moveHardwareCursor(to: start, button: .left)
        Thread.sleep(forTimeInterval: 0.02)
        postMouse(.leftMouseDown, at: start, button: .left, clickState: 1)

        for i in 1...steps {
            try SafetyGuard.shared.checkNotStopped()
            let t = Double(i) / Double(steps)
            let cur = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
            SafetyGuard.shared.markSyntheticCursor(cur)
            postMouse(.leftMouseDragged, at: cur, button: .left, clickState: 1)
            Thread.sleep(forTimeInterval: stepDelay)
        }

        SafetyGuard.shared.markSyntheticCursor(end)
        postMouse(.leftMouseUp, at: end, button: .left, clickState: 1)
        return SimpleOKDTO(ok: true, detail: "Dragged to (\(Int(x2)), \(Int(y2)))")
    }

    static func scroll(x: Double, y: Double, deltaX: Int, deltaY: Int, repeatCount: Int = 1, delayMs: Int = 35) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let pt = CGPoint(x: x, y: y)
        // Actually warp hardware pointer so scroll wheel targets the window under (x, y)
        // instead of scrolling whichever window previously held the user's cursor.
        moveHardwareCursor(to: pt, button: .left)
        Thread.sleep(forTimeInterval: 0.02)

        let count = max(1, min(100, repeatCount))
        let delaySec = Double(max(10, min(1000, delayMs))) / 1000.0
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
        return SimpleOKDTO(ok: true, detail: "Scrolled (\(deltaX), \(deltaY)) x\(count)")
    }

    static func typeText(text: String, method: String, clearFirst: Bool) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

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
            return SimpleOKDTO(ok: true, detail: "Typed \(text.count) chars via lossless clipboard")
        }

        for scalar in text.utf16 {
            try SafetyGuard.shared.checkNotStopped()
            var unit = scalar
            let src = cleanEventSource()
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
               let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                down.flags = []
                up.flags = []
                down.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                up.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
                down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &unit)
                up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &unit)
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
            }
            Thread.sleep(forTimeInterval: 0.008)
        }

        return SimpleOKDTO(ok: true, detail: "Typed \(text.count) chars via keystrokes")
    }

    static func pressKey(key: String, modifiers: [String], repeatCount: Int = 1, delayMs: Int = 35) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        guard let code = keyCode(for: key) else {
            throw DriverError.unsupported("Unknown key name: \"\(key)\"")
        }

        let flags = modifierFlags(for: modifiers)
        let count = max(1, min(100, repeatCount))
        let delaySec = Double(max(15, min(1000, delayMs))) / 1000.0
        for i in 0..<count {
            try SafetyGuard.shared.checkNotStopped()
            postKey(code, flags: flags, keyDown: true)
            Thread.sleep(forTimeInterval: 0.015)
            postKey(code, flags: flags, keyDown: false)
            if !flags.isEmpty {
                // Explicitly clear synthetic modifier state so the very next keystroke
                // never inherits a lingering Cmd/Ctrl/Option flag (e.g. Cmd+A -> 't' turning into Cmd+T).
                clearSyntheticModifiers(for: flags)
            }
            if i + 1 < count {
                Thread.sleep(forTimeInterval: delaySec)
            }
        }
        return SimpleOKDTO(ok: true, detail: "Pressed \(key)\(count > 1 ? " x\(count)" : "")")
    }

    static func hotkey(keys: [String], repeatCount: Int = 1, delayMs: Int = 40) throws -> SimpleOKDTO {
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

        return try pressKey(key: target, modifiers: mods, repeatCount: repeatCount, delayMs: delayMs)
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

    private static func postKey(_ code: CGKeyCode, flags: CGEventFlags, keyDown: Bool) {
        let src = cleanEventSource()
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: keyDown) {
            ev.flags = flags
            ev.setIntegerValueField(.eventSourceUserData, value: SafetyGuard.syntheticEventTag)
            ev.post(tap: .cghidEventTap)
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

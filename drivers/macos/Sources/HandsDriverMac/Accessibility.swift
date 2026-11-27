import ApplicationServices
import CoreGraphics
import Foundation

enum AccessibilityEngine {
    private static let interactiveRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXSecureTextField",
        "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
        "AXMenuItem", "AXMenuButton", "AXLink", "AXTab", "AXTabGroup",
        "AXSlider", "AXDisclosureTriangle", "AXIncrementor",
        "AXRow", "AXCell", "AXOutlineRow", "AXSegmentedControl", "AXSearchField"
    ]

    private static let secureRoles: Set<String> = [
        "AXSecureTextField"
    ]

    static func takeSnapshot(
        app: String?,
        windowId: Int?,
        maxDepth: Int,
        maxNodes: Int,
        includeMenubar: Bool
    ) throws -> AxSnapshotResultDTO {
        try Permissions.requireAccessibility()
        let winInfo = try WindowManager.resolveWindow(app: app, pid: nil, windowId: windowId)
        let appEl = AXUIElementCreateApplication(pid_t(winInfo.pid))

        let rootWindow = findMatchingAxWindow(appEl: appEl, winInfo: winInfo) ?? appEl
        let rootTitle = stringAttr(rootWindow, kAXTitleAttribute) ?? winInfo.title
        let rootBounds = rectAttr(rootWindow) ?? winInfo.bounds

        var nodes: [AxNodeDTO] = []
        var truncated = false
        var refIndex = 0
        // Deduplicate child AXStaticText overlapping identical parent button labels
        var seenInteractiveSignatures: Set<String> = []

        func walk(_ el: AXUIElement, depth: Int, path: [Int]) {
            if nodes.count >= maxNodes {
                truncated = true
                return
            }
            if depth > maxDepth {
                return
            }

            let role = stringAttr(el, kAXRoleAttribute) ?? "AXUnknown"
            if !includeMenubar && (role == "AXMenuBar" || role == "AXMenuBarItem") {
                return
            }

            let subrole = stringAttr(el, kAXSubroleAttribute) ?? ""
            let isSecure = secureRoles.contains(role) || subrole == "AXSecureTextField"
            let bounds = rectAttr(el) ?? RectDTO(x: 0, y: 0, width: 0, height: 0)
            let hasGeometry = bounds.width > 1 && bounds.height > 1

            let title = stringAttr(el, kAXTitleAttribute) ?? ""
            let desc = stringAttr(el, kAXDescriptionAttribute) ?? ""
            let placeholder = stringAttr(el, "AXPlaceholderValue") ?? ""
            let help = stringAttr(el, kAXHelpAttribute) ?? ""
            let identifier = stringAttr(el, "AXIdentifier") ?? ""

            let label = [title, desc, placeholder, help, identifier]
                .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""

            let rawValue: String? = isSecure ? nil : stringAttr(el, kAXValueAttribute)
            let enabled = boolAttr(el, kAXEnabledAttribute) ?? true
            let focused = boolAttr(el, kAXFocusedAttribute) ?? false

            var actions = actionNames(el)
            if !isSecure && isAttributeSettable(el, kAXValueAttribute) && !actions.contains("AXSetValue") {
                actions.append("AXSetValue")
            }

            let isInteractive = interactiveRoles.contains(role) || actions.contains("AXPress")
            let isInformativeText = (role == "AXStaticText" || role == "AXHeading") &&
                (!label.isEmpty || !(rawValue ?? "").isEmpty)

            if hasGeometry && (isInteractive || isInformativeText) {
                let finalLabel = !label.isEmpty ? label : (rawValue ?? "")
                let trimmedLabel = finalLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                let cxBucket = Int((bounds.x + bounds.width / 2.0) / 16.0)
                let cyBucket = Int((bounds.y + bounds.height / 2.0) / 16.0)
                let sig = "\(trimmedLabel.lowercased())|\(cxBucket)|\(cyBucket)"

                let skipRedundantStaticText = !isInteractive && !trimmedLabel.isEmpty && seenInteractiveSignatures.contains(sig)
                if !skipRedundantStaticText {
                    if isInteractive && !trimmedLabel.isEmpty {
                        seenInteractiveSignatures.insert(sig)
                    }
                    refIndex += 1
                    nodes.append(AxNodeDTO(
                        ref: "@e\(refIndex)",
                        role: role,
                        label: String(trimmedLabel.prefix(160)),
                        value: isSecure ? nil : rawValue.map { String($0.prefix(240)) },
                        enabled: enabled,
                        focused: focused,
                        is_secure: isSecure,
                        bounds: bounds,
                        actions: actions,
                        path: path
                    ))
                }
            }

            guard let children = childrenOf(el) else { return }
            for (idx, child) in children.enumerated() {
                if nodes.count >= maxNodes {
                    truncated = true
                    break
                }
                walk(child, depth: depth + 1, path: path + [idx])
            }
        }

        walk(rootWindow, depth: 0, path: [])

        return AxSnapshotResultDTO(
            app: winInfo.app,
            pid: winInfo.pid,
            window_id: winInfo.window_id > 0 ? winInfo.window_id : nil,
            window_title: rootTitle,
            window_bounds: rootBounds,
            nodes: nodes,
            truncated: truncated
        )
    }

    static func performAction(
        pid: Int,
        windowId: Int?,
        path: [Int],
        action: String,
        value: String?
    ) throws -> SimpleOKDTO {
        try Permissions.requireAccessibility()
        try SafetyGuard.shared.checkNotStopped()

        let winInfo = try WindowManager.resolveWindow(app: nil, pid: pid, windowId: windowId)
        let appEl = AXUIElementCreateApplication(pid_t(pid))
        guard let rootWindow = findMatchingAxWindow(appEl: appEl, winInfo: winInfo) ?? Optional(appEl) else {
            throw DriverError.windowNotFound("Could not resolve AX root for pid \(pid)")
        }

        var current = rootWindow
        for childIndex in path {
            guard let children = childrenOf(current), childIndex >= 0, childIndex < children.count else {
                throw DriverError.elementNotFound("AX element path \(path) is no longer valid (stale snapshot).")
            }
            current = children[childIndex]
        }

        let role = stringAttr(current, kAXRoleAttribute) ?? ""
        let subrole = stringAttr(current, kAXSubroleAttribute) ?? ""
        if secureRoles.contains(role) || subrole == "AXSecureTextField" {
            throw DriverError.secureFieldRefused("Refused AX action on secure password field.")
        }

        switch action {
        case "press":
            let err = AXUIElementPerformAction(current, kAXPressAction as CFString)
            if err != .success {
                throw DriverError.elementNotFound("AXPress failed with AXError=\(err.rawValue)")
            }
            return SimpleOKDTO(ok: true, detail: "ax_press")
        case "set_value":
            guard let text = value else {
                throw DriverError.internalError("Missing value for ax_action set_value")
            }
            let err = AXUIElementSetAttributeValue(current, kAXValueAttribute as CFString, text as CFTypeRef)
            if err != .success {
                throw DriverError.elementNotFound("AXSetValue failed with AXError=\(err.rawValue)")
            }
            return SimpleOKDTO(ok: true, detail: "ax_set_value")
        case "focus":
            let err = AXUIElementSetAttributeValue(current, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if err != .success {
                throw DriverError.elementNotFound("AXFocused failed with AXError=\(err.rawValue)")
            }
            return SimpleOKDTO(ok: true, detail: "ax_focus")
        default:
            throw DriverError.unsupported("Unsupported ax_action: \(action)")
        }
    }

    private static func findMatchingAxWindow(appEl: AXUIElement, winInfo: WindowInfoDTO) -> AXUIElement? {
        var windowsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef) == .success,
           let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty {
            if !winInfo.title.isEmpty {
                if let match = axWindows.first(where: { stringAttr($0, kAXTitleAttribute) == winInfo.title }) {
                    return match
                }
            }
            if winInfo.bounds.width > 0 {
                if let match = axWindows.first(where: { w in
                    guard let r = rectAttr(w) else { return false }
                    return abs(r.x - winInfo.bounds.x) < 12 &&
                           abs(r.y - winInfo.bounds.y) < 12 &&
                           abs(r.width - winInfo.bounds.width) < 12
                }) {
                    return match
                }
            }
            return axWindows.first
        }

        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef {
            return (focused as! AXUIElement)
        }
        return nil
    }

    private static func childrenOf(_ el: AXUIElement) -> [AXUIElement]? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &ref) == .success else {
            return nil
        }
        return ref as? [AXUIElement]
    }

    private static func stringAttr(_ el: AXUIElement, _ attr: String) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let val = ref else {
            return nil
        }
        if let s = val as? String { return s }
        if let num = val as? NSNumber { return num.stringValue }
        return nil
    }

    private static func boolAttr(_ el: AXUIElement, _ attr: String) -> Bool? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let val = ref else {
            return nil
        }
        return (val as? NSNumber)?.boolValue
    }

    private static func rectAttr(_ el: AXUIElement) -> RectDTO? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard
            AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
            AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
            let pVal = posRef, let sVal = sizeRef
        else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard
            AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
            AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
        else {
            return nil
        }
        return RectDTO(x: Double(pt.x), y: Double(pt.y), width: Double(sz.width), height: Double(sz.height))
    }

    private static func actionNames(_ el: AXUIElement) -> [String] {
        var namesRef: CFArray?
        guard AXUIElementCopyActionNames(el, &namesRef) == .success,
              let arr = namesRef as? [String] else {
            return []
        }
        return arr
    }

    private static func isAttributeSettable(_ el: AXUIElement, _ attr: String) -> Bool {
        var settable: DarwinBoolean = false
        let err = AXUIElementIsAttributeSettable(el, attr as CFString, &settable)
        return err == .success && settable.boolValue
    }
}

import ApplicationServices
import CoreGraphics
import Foundation

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ identifier: UnsafeMutablePointer<CGWindowID>) -> AXError

enum AccessibilityEngine {
    private static let interactiveRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXSecureTextField",
        "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
        "AXMenuItem", "AXMenuButton", "AXLink", "AXTab", "AXTabGroup",
        "AXSlider", "AXDisclosureTriangle", "AXIncrementor",
        "AXRow", "AXCell", "AXOutlineRow", "AXSegmentedControl", "AXSearchField"
    ]

    private static let settableValueRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
        "AXSlider", "AXIncrementor", "AXCheckBox", "AXWebArea"
    ]

    private static let containerRolesSkipActions: Set<String> = [
        "AXWindow", "AXApplication", "AXScrollArea", "AXSplitGroup",
        "AXToolbar", "AXScrollBar", "AXLayoutArea", "AXList", "AXOutline",
        "AXTable", "AXColumn", "AXSheet", "AXDrawer"
    ]

    private static let secureRoles: Set<String> = [
        "AXSecureTextField"
    ]

    // Batched attribute list fetched in a single Mach IPC call per visited element
    private static let batchAttributes: CFArray = [
        kAXRoleAttribute,
        kAXSubroleAttribute,
        kAXPositionAttribute,
        kAXSizeAttribute,
        kAXTitleAttribute,
        kAXDescriptionAttribute,
        "AXPlaceholderValue",
        kAXHelpAttribute,
        "AXIdentifier",
        kAXValueAttribute,
        kAXEnabledAttribute,
        kAXFocusedAttribute,
        kAXChildrenAttribute
    ] as CFArray

    static func takeSnapshot(
        app: String?,
        windowId: Int?,
        maxDepth: Int,
        maxNodes: Int,
        includeMenubar: Bool
    ) throws -> AxSnapshotResultDTO {
        try Permissions.requireAccessibility()
        let clampedDepth = max(1, min(64, maxDepth))
        let clampedNodes = max(1, min(2000, maxNodes))
        let maxVisited = 10_000
        let deadline = ProcessInfo.processInfo.systemUptime + 4.0
        var visitedCount = 0
        let winInfo = try WindowManager.resolveWindow(app: app, pid: nil, windowId: windowId)
        guard let pid32 = Int32(exactly: winInfo.pid) else {
            throw DriverError.windowNotFound("Invalid pid \(winInfo.pid)")
        }
        let appEl = AXUIElementCreateApplication(pid32)
        // Wake Chromium/Chrome/Electron lazy web-DOM accessibility trees reliably
        AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)

        let rootWindow = findMatchingAxWindow(appEl: appEl, winInfo: winInfo, strictWindowId: false) ?? appEl
        let rootTitle = stringAttr(rootWindow, kAXTitleAttribute) ?? winInfo.title
        let rawRootBounds = rectAttr(rootWindow) ?? winInfo.bounds
        let rootBounds = (rawRootBounds.x.isFinite && rawRootBounds.y.isFinite && rawRootBounds.width.isFinite && rawRootBounds.height.isFinite)
            ? rawRootBounds
            : winInfo.bounds

        var nodes: [AxNodeDTO] = []
        var truncated = false
        var refIndex = 0
        // Deduplicate child AXStaticText overlapping identical parent button labels
        var seenInteractiveSignatures: Set<String> = []

        func walk(_ el: AXUIElement, depth: Int, path: [Int]) {
            if nodes.count >= clampedNodes || visitedCount >= maxVisited || ProcessInfo.processInfo.systemUptime > deadline {
                truncated = true
                return
            }
            if depth > clampedDepth {
                return
            }
            visitedCount += 1

            // Single batched Mach IPC call for all 13 attributes (4-6x faster than individual calls)
            var valuesRef: CFArray?
            let batchErr = AXUIElementCopyMultipleAttributeValues(el, batchAttributes, [], &valuesRef)
            let vals = (batchErr == .success ? (valuesRef as? [AnyObject]) : nil) ?? []
            func rawVal(_ idx: Int) -> AnyObject? {
                idx < vals.count ? vals[idx] : nil
            }

            let role = extractString(rawVal(0)) ?? stringAttr(el, kAXRoleAttribute) ?? "AXUnknown"
            if !includeMenubar && (role == "AXMenuBar" || role == "AXMenuBarItem") {
                return
            }

            let subrole = extractString(rawVal(1)) ?? ""
            let isSecure = secureRoles.contains(role) || subrole == "AXSecureTextField"
            let bounds = extractRect(rawVal(2), rawVal(3)) ?? RectDTO(x: 0, y: 0, width: 0, height: 0)
            let hasGeometry =
                bounds.x.isFinite && bounds.y.isFinite &&
                bounds.width.isFinite && bounds.height.isFinite &&
                bounds.width > 1 && bounds.height > 1
            let visibleInViewport: Bool = {
                guard hasGeometry else { return false }
                guard rootBounds.width > 10 && rootBounds.height > 10 else { return true }
                return (bounds.x + bounds.width) > (rootBounds.x - 4) &&
                    bounds.x < (rootBounds.x + rootBounds.width + 4) &&
                    (bounds.y + bounds.height) > (rootBounds.y - 4) &&
                    bounds.y < (rootBounds.y + rootBounds.height + 4)
            }()

            let title = extractString(rawVal(4)) ?? ""
            let desc = extractString(rawVal(5)) ?? ""
            let placeholder = extractString(rawVal(6)) ?? ""
            let help = extractString(rawVal(7)) ?? ""
            let identifier = extractString(rawVal(8)) ?? ""

            let label = [title, desc, placeholder, help, identifier]
                .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""

            let rawValue: String? = isSecure ? nil : extractString(rawVal(9))
            let enabled = extractBool(rawVal(10)) ?? true
            let focused = extractBool(rawVal(11)) ?? false

            let isStaticOrHeading = (role == "AXStaticText" || role == "AXHeading")
            let isKnownInteractive = interactiveRoles.contains(role)

            var actions: [String] = []
            if hasGeometry && !containerRolesSkipActions.contains(role) {
                if isKnownInteractive || (!isStaticOrHeading && !label.isEmpty) {
                    actions = actionNames(el)
                }
                if !isSecure && settableValueRoles.contains(role) && !actions.contains("AXSetValue") {
                    if isAttributeSettable(el, kAXValueAttribute) {
                        actions.append("AXSetValue")
                    }
                }
            }

            let isInteractive = isKnownInteractive || actions.contains("AXPress")
            let isInformativeText = isStaticOrHeading &&
                (!label.isEmpty || !(rawValue ?? "").isEmpty)

            if visibleInViewport && (isInteractive || isInformativeText) {
                let finalLabel = !label.isEmpty ? label : (rawValue ?? "")
                let trimmedLabel = finalLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                let cxRaw = (bounds.x + bounds.width / 2.0) / 16.0
                let cyRaw = (bounds.y + bounds.height / 2.0) / 16.0
                let cxBucket = cxRaw.isFinite ? Int(max(-1_000_000.0, min(1_000_000.0, cxRaw))) : 0
                let cyBucket = cyRaw.isFinite ? Int(max(-1_000_000.0, min(1_000_000.0, cyRaw))) : 0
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

            guard let children = extractChildren(rawVal(12)) ?? (batchErr != .success ? childrenOf(el) : nil) else {
                return
            }
            for (idx, child) in children.enumerated() {
                if nodes.count >= clampedNodes || visitedCount >= maxVisited || ProcessInfo.processInfo.systemUptime > deadline {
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
        guard let pid32 = Int32(exactly: winInfo.pid) else {
            throw DriverError.windowNotFound("Invalid pid \(winInfo.pid)")
        }
        let appEl = AXUIElementCreateApplication(pid32)
        let rootWindow: AXUIElement
        if let wid = windowId, wid > 0 {
            guard let exact = findMatchingAxWindow(appEl: appEl, winInfo: winInfo, strictWindowId: true) else {
                throw DriverError.windowNotFound("AX window #\(wid) is no longer available (closed, minimized, or in another Space).")
            }
            rootWindow = exact
        } else {
            rootWindow = findMatchingAxWindow(appEl: appEl, winInfo: winInfo, strictWindowId: false) ?? appEl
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

    private static func extractString(_ obj: AnyObject?) -> String? {
        guard let val = obj else { return nil }
        if CFGetTypeID(val) == AXValueGetTypeID() { return nil }
        if let s = val as? String { return s }
        if let num = val as? NSNumber { return num.stringValue }
        return nil
    }

    private static func extractBool(_ obj: AnyObject?) -> Bool? {
        guard let val = obj else { return nil }
        if CFGetTypeID(val) == AXValueGetTypeID() { return nil }
        return (val as? NSNumber)?.boolValue
    }

    private static func extractRect(_ posObj: AnyObject?, _ sizeObj: AnyObject?) -> RectDTO? {
        guard let pVal = posObj, let sVal = sizeObj else { return nil }
        guard CFGetTypeID(pVal) == AXValueGetTypeID(), CFGetTypeID(sVal) == AXValueGetTypeID() else {
            return nil
        }
        let axPos = pVal as! AXValue
        let axSize = sVal as! AXValue
        guard AXValueGetType(axPos) == .cgPoint, AXValueGetType(axSize) == .cgSize else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(axPos, .cgPoint, &pt), AXValueGetValue(axSize, .cgSize, &sz) else {
            return nil
        }
        return RectDTO(x: Double(pt.x), y: Double(pt.y), width: Double(sz.width), height: Double(sz.height))
    }

    private static func extractChildren(_ obj: AnyObject?) -> [AXUIElement]? {
        guard let val = obj else { return nil }
        if CFGetTypeID(val) == AXValueGetTypeID() { return nil }
        return val as? [AXUIElement]
    }

    private static func findMatchingAxWindow(appEl: AXUIElement, winInfo: WindowInfoDTO, strictWindowId: Bool) -> AXUIElement? {
        var windowsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef) == .success,
           let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty {
            if winInfo.window_id > 0 {
                for w in axWindows {
                    var cgWid: CGWindowID = 0
                    if _AXUIElementGetWindow(w, &cgWid) == .success, Int(cgWid) == winInfo.window_id {
                        return w
                    }
                }
                if strictWindowId {
                    return nil
                }
            }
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
        if strictWindowId {
            return nil
        }

        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef,
           CFGetTypeID(focused) == AXUIElementGetTypeID() {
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

    private static func rectAttr(_ el: AXUIElement) -> RectDTO? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard
            AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
            AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success
        else {
            return nil
        }
        return extractRect(posRef, sizeRef)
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

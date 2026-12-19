import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ identifier: UnsafeMutablePointer<CGWindowID>) -> AXError

enum WindowManager {
    private static let localizedAliasMap: [String: [String]] = [
        "备忘录": ["Notes", "com.apple.Notes"],
        "notes": ["备忘录", "com.apple.Notes"],
        "计算器": ["Calculator", "com.apple.calculator"],
        "calculator": ["计算器", "com.apple.calculator"],
        "访达": ["Finder", "com.apple.finder"],
        "finder": ["访达", "com.apple.finder"],
        "微信": ["WeChat", "com.tencent.xinWeChat"],
        "wechat": ["微信", "com.tencent.xinWeChat"],
        "终端": ["Terminal", "com.apple.Terminal"],
        "terminal": ["终端", "com.apple.Terminal"],
        "系统设置": ["System Settings", "System Preferences", "com.apple.systempreferences"],
        "system settings": ["系统设置", "com.apple.systempreferences"],
        "日历": ["Calendar", "com.apple.iCal"],
        "calendar": ["日历", "com.apple.iCal"],
        "邮件": ["Mail", "com.apple.mail"],
        "mail": ["邮件", "com.apple.mail"],
        "提醒事项": ["Reminders", "com.apple.reminders"],
        "reminders": ["提醒事项", "com.apple.reminders"],
        "音乐": ["Music", "com.apple.Music"],
        "music": ["音乐", "com.apple.Music"],
        "照片": ["Photos", "com.apple.Photos"],
        "photos": ["照片", "com.apple.Photos"],
        "信息": ["Messages", "com.apple.MobileSMS"],
        "messages": ["信息", "com.apple.MobileSMS"],
        "预览": ["Preview", "com.apple.Preview"],
        "preview": ["预览", "com.apple.Preview"],
        "活动监视器": ["Activity Monitor", "com.apple.ActivityMonitor"],
        "activity monitor": ["活动监视器", "com.apple.ActivityMonitor"],
        "飞书": ["Lark", "Feishu", "com.electron.lark"],
        "feishu": ["飞书", "Lark", "com.electron.lark"],
        "safari浏览器": ["Safari", "com.apple.Safari"],
        "safari": ["Safari浏览器", "com.apple.Safari"]
    ]

    private static func queryCandidates(for raw: String) -> [String] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        var out: [String] = [lower]
        if let aliases = localizedAliasMap[lower] {
            for a in aliases {
                let al = a.lowercased()
                if !out.contains(al) { out.append(al) }
            }
        }
        return out
    }

    private static func runningAppIdentifiers(_ app: NSRunningApplication) -> [String] {
        var names: [String] = []
        if let loc = app.localizedName, !loc.isEmpty {
            names.append(loc.lowercased())
        }
        if let bundleName = app.bundleURL?.deletingPathExtension().lastPathComponent, !bundleName.isEmpty {
            names.append(bundleName.lowercased())
        }
        if let bid = app.bundleIdentifier, !bid.isEmpty {
            names.append(bid.lowercased())
        }
        return names
    }

    private static func buildPidNameMap() -> [Int: [String]] {
        var map: [Int: [String]] = [:]
        for app in NSWorkspace.shared.runningApplications {
            map[Int(app.processIdentifier)] = runningAppIdentifiers(app)
        }
        return map
    }

    private static func matchesQuery(names: [String], queries: [String], exact: Bool) -> Bool {
        for q in queries {
            for n in names {
                if exact {
                    if n == q { return true }
                } else {
                    if n.contains(q) { return true }
                }
            }
        }
        return false
    }

    static func listWindows(appFilter: String?, includeMinimized: Bool) -> ListWindowsResultDTO {
        let ownPid = ProcessInfo.processInfo.processIdentifier
        let frontmostApp = NSWorkspace.shared.frontmostApplication
        let frontmostPid = frontmostApp?.processIdentifier ?? -1

        let onScreenList = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        let onScreenIds: Set<Int> = Set(onScreenList.compactMap { $0[kCGWindowNumber as String] as? Int })

        let rawList: [[String: Any]]
        if includeMinimized {
            rawList = (CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        } else {
            rawList = onScreenList
        }

        let needle = appFilter?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let queries = needle.isEmpty ? [] : queryCandidates(for: needle)
        let pidNames = queries.isEmpty ? [:] : buildPidNameMap()
        var results: [WindowInfoDTO] = []

        for info in rawList {
            guard
                let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
                let pid = info[kCGWindowOwnerPID as String] as? Int, pid != Int(ownPid),
                let wid = info[kCGWindowNumber as String] as? Int,
                let ownerName = info[kCGWindowOwnerName as String] as? String,
                let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                let cgRect = CGRect(dictionaryRepresentation: boundsDict)
            else {
                continue
            }

            let alpha = (info[kCGWindowAlpha as String] as? Double) ?? 1.0
            if alpha <= 0.01 { continue }

            let title = (info[kCGWindowName as String] as? String) ?? ""
            if cgRect.width < 60 || cgRect.height < 40 { continue }
            if title.isEmpty && cgRect.height < 60 { continue }

            if !queries.isEmpty {
                var names = pidNames[pid] ?? []
                names.append(ownerName.lowercased())
                if !matchesQuery(names: names, queries: queries, exact: false) {
                    continue
                }
            }

            let isOnScreen = onScreenIds.contains(wid)

            results.append(WindowInfoDTO(
                window_id: wid,
                pid: pid,
                app: ownerName,
                title: title,
                bounds: RectDTO(
                    x: Double(cgRect.origin.x),
                    y: Double(cgRect.origin.y),
                    width: Double(cgRect.size.width),
                    height: Double(cgRect.size.height)
                ),
                is_frontmost: pid == Int(frontmostPid) && isOnScreen,
                is_minimized: !isOnScreen
            ))
        }

        return ListWindowsResultDTO(
            windows: results,
            frontmost_app: frontmostApp?.localizedName
        )
    }

    private static func rankWindow(_ w: WindowInfoDTO) -> (Int, Int, Int, Double) {
        let onScreenScore = w.is_minimized ? 0 : 1
        let frontScore = w.is_frontmost ? 1 : 0
        let titledScore = w.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0 : 1
        let area = w.bounds.width * w.bounds.height
        return (onScreenScore, frontScore, titledScore, area)
    }

    private static func bestWindow(in candidates: [WindowInfoDTO]) -> WindowInfoDTO? {
        candidates.max { a, b in
            let ra = rankWindow(a)
            let rb = rankWindow(b)
            if ra.0 != rb.0 { return ra.0 < rb.0 }
            if ra.1 != rb.1 { return ra.1 < rb.1 }
            if ra.2 != rb.2 { return ra.2 < rb.2 }
            return ra.3 < rb.3
        }
    }

    static func resolveWindow(app: String?, pid: Int?, windowId: Int?) throws -> WindowInfoDTO {
        let list = listWindows(appFilter: nil, includeMinimized: true).windows

        if let wid = windowId {
            if let hit = list.first(where: { $0.window_id == wid }) {
                return hit
            }
            throw DriverError.windowNotFound("No window found with window_id=\(wid)")
        }

        if let targetPid = pid {
            let pidMatches = list.filter { $0.pid == targetPid }
            if let best = bestWindow(in: pidMatches) {
                return best
            }
            if let running = NSRunningApplication(processIdentifier: pid_t(targetPid)) {
                return WindowInfoDTO(
                    window_id: 0,
                    pid: targetPid,
                    app: running.localizedName ?? "pid:\(targetPid)",
                    title: "",
                    bounds: RectDTO(x: 0, y: 0, width: 0, height: 0),
                    is_frontmost: running.isActive,
                    is_minimized: true
                )
            }
            throw DriverError.windowNotFound("No application found with pid=\(targetPid)")
        }

        if let appName = app?.trimmingCharacters(in: .whitespacesAndNewlines), !appName.isEmpty {
            let queries = queryCandidates(for: appName)
            let pidNames = buildPidNameMap()

            let exactMatches = list.filter { w in
                var names = pidNames[w.pid] ?? []
                names.append(w.app.lowercased())
                return matchesQuery(names: names, queries: queries, exact: true)
            }
            if let best = bestWindow(in: exactMatches) {
                return best
            }

            let partialMatches = list.filter { w in
                var names = pidNames[w.pid] ?? []
                names.append(w.app.lowercased())
                return matchesQuery(names: names, queries: queries, exact: false)
            }
            if let best = bestWindow(in: partialMatches) {
                return best
            }

            let runningApps = NSWorkspace.shared.runningApplications
            if let running = runningApps.first(where: {
                matchesQuery(names: runningAppIdentifiers($0), queries: queries, exact: true)
            }) ?? runningApps.first(where: {
                matchesQuery(names: runningAppIdentifiers($0), queries: queries, exact: false)
            }) {
                return WindowInfoDTO(
                    window_id: 0,
                    pid: Int(running.processIdentifier),
                    app: running.localizedName ?? appName,
                    title: "",
                    bounds: RectDTO(x: 0, y: 0, width: 0, height: 0),
                    is_frontmost: running.isActive,
                    is_minimized: true
                )
            }

            throw DriverError.windowNotFound("No running window/application matched \"\(appName)\"")
        }

        if let best = bestWindow(in: list) {
            return best
        }

        throw DriverError.windowNotFound("No visible desktop windows found.")
    }

    /// Resolves localized display names (e.g. "备忘录" -> /System/Applications/Notes.app)
    /// as well as English bundle names & bundle IDs across standard macOS app directories.
    private static func findAppBundleURL(matching appName: String) -> URL? {
        let queries = queryCandidates(for: appName)
        let fm = FileManager.default
        let searchDirs = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            (NSHomeDirectory() as NSString).appendingPathComponent("Applications")
        ]

        var partialHit: URL?
        for dir in searchDirs {
            let dirURL = URL(fileURLWithPath: dir)
            guard let items = try? fm.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) else {
                continue
            }
            for item in items where item.pathExtension.lowercased() == "app" {
                let fileName = item.deletingPathExtension().lastPathComponent.lowercased()
                let displayName = fm.displayName(atPath: item.path)
                    .replacingOccurrences(of: ".app", with: "", options: [.caseInsensitive, .anchored, .backwards])
                    .lowercased()
                let names = [fileName, displayName]
                if matchesQuery(names: names, queries: queries, exact: true) {
                    return item
                }
                if partialHit == nil && matchesQuery(names: names, queries: queries, exact: false) {
                    partialHit = item
                }
            }
        }
        return partialHit
    }

    /// Reliably brings a macOS app/window to front:
    /// 1) Launches the app if not running (resolving both localized & English names when launch=true)
    /// 2) Unhides & activates the running application
    /// 3) Un-minimizes Dock-minimized AXWindows & sends AXRaise
    /// 4) If still windowless/off-screen (e.g. WPS/Chrome with closed main window), reopens via `/usr/bin/open`
    /// 5) Returns the fresh on-screen window_id, title, and bounds immediately.
    static func focusApp(app: String?, pid: Int?, windowId: Int?, launch: Bool) throws -> FocusAppResultDTO {
        var relaunched = false
        var unminimized = false
        var target: WindowInfoDTO

        do {
            target = try resolveWindow(app: app, pid: pid, windowId: windowId)
        } catch {
            guard launch, let appName = app?.trimmingCharacters(in: .whitespacesAndNewlines), !appName.isEmpty else {
                throw error
            }
            let resolvedURL = findAppBundleURL(matching: appName)
            try openViaLaunchServices(appName: appName, bundleURL: resolvedURL)
            relaunched = true

            // Poll up to 2.0s for the newly launched process/window to appear
            let deadline = Date().addingTimeInterval(2.0)
            var found: WindowInfoDTO?
            while Date() < deadline {
                if let win = try? resolveWindow(app: appName, pid: nil, windowId: nil) {
                    found = win
                    if win.window_id > 0 && !win.is_minimized { break }
                }
                Thread.sleep(forTimeInterval: 0.1)
            }
            guard let launchedTarget = found else {
                throw DriverError.windowNotFound("Launched \"\(appName)\" but no window/process appeared within 2s.")
            }
            target = launchedTarget
        }

        guard let running = NSRunningApplication(processIdentifier: pid_t(target.pid)) else {
            throw DriverError.windowNotFound("Process \(target.pid) is no longer running.")
        }

        // Step 1: Unhide & activate (accessory background drivers pair activate with AXFrontmost)
        let activateOnce = {
            DispatchQueue.main.sync {
                if running.isHidden {
                    running.unhide()
                }
                let opts: NSApplication.ActivationOptions = windowId != nil ? [] : [.activateAllWindows]
                _ = running.activate(options: opts)
            }
            if Permissions.hasAccessibility() {
                let appEl = AXUIElementCreateApplication(pid_t(target.pid))
                AXUIElementSetAttributeValue(appEl, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            }
        }
        activateOnce()

        // Step 2: Un-minimize & AXRaise via Accessibility API.
        // When a specific window_id was requested, target ONLY that window so we never
        // accidentally un-minimize or raise another window of the same app on top of it.
        if Permissions.hasAccessibility() {
            let appEl = AXUIElementCreateApplication(pid_t(target.pid))
            var windowsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef) == .success,
               let axWindows = windowsRef as? [AXUIElement] {
                let requestedWid = windowId ?? (target.window_id > 0 ? target.window_id : nil)
                var targeted: [AXUIElement] = []
                if let wantWid = requestedWid {
                    for w in axWindows {
                        var cgWid: CGWindowID = 0
                        if _AXUIElementGetWindow(w, &cgWid) == .success, Int(cgWid) == wantWid {
                            targeted.append(w)
                            break
                        }
                    }
                }
                let toRaise = (windowId != nil) ? targeted : (targeted.isEmpty ? axWindows : targeted)
                for w in toRaise {
                    var minRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(w, kAXMinimizedAttribute as CFString, &minRef) == .success,
                       let isMin = (minRef as? NSNumber)?.boolValue, isMin {
                        AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                        unminimized = true
                    }
                    AXUIElementPerformAction(w, kAXRaiseAction as CFString)
                    AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
                }
            }
        }

        // Step 3: Wait briefly for window to appear on-screen
        let requestedWid = windowId ?? (target.window_id > 0 ? target.window_id : nil)
        var fresh = waitForOnScreenWindow(pid: target.pid, app: target.app, windowId: requestedWid, timeout: 0.35)

        // Step 4: If still no on-screen window (e.g. closed main window like WPS / Finder / Safari),
        // reopen via bundle URL (equivalent to clicking the Dock icon)
        if fresh == nil && launch {
            if let bundleURL = running.bundleURL {
                try? openViaLaunchServices(appName: target.app, bundleURL: bundleURL)
                relaunched = true
                fresh = waitForOnScreenWindow(pid: target.pid, app: target.app, windowId: nil, timeout: 0.85)
            }
            activateOnce()
        }

        let finalWin = fresh ?? (try? resolveWindow(app: target.app, pid: target.pid, windowId: requestedWid)) ?? (try? resolveWindow(app: target.app, pid: target.pid, windowId: nil)) ?? target

        // Step 5: Verify target app actually became frontmost (retry activation once if macOS lagged)
        var isFrontmost = waitForFrontmost(pid: finalWin.pid, timeout: 0.25)
        if !isFrontmost {
            activateOnce()
            isFrontmost = waitForFrontmost(pid: finalWin.pid, timeout: 0.25)
        }

        return FocusAppResultDTO(
            ok: true,
            app: finalWin.app,
            pid: finalWin.pid,
            window_id: finalWin.window_id > 0 ? finalWin.window_id : nil,
            title: finalWin.title,
            bounds: finalWin.bounds.width > 0 ? finalWin.bounds : nil,
            unminimized: unminimized,
            relaunched: relaunched,
            is_frontmost: isFrontmost,
            detail: "Focused \(finalWin.app)\(finalWin.window_id > 0 ? " (#\(finalWin.window_id))" : "")\(isFrontmost ? "" : " (not frontmost)")"
        )
    }

    private static func waitForFrontmost(pid: Int, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid) {
                return true
            }
            Thread.sleep(forTimeInterval: 0.03)
        }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid)
    }

    private static func waitForOnScreenWindow(pid: Int, app: String, windowId: Int? = nil, timeout: TimeInterval) -> WindowInfoDTO? {
        let queries = queryCandidates(for: app)
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let onScreen = listWindows(appFilter: nil, includeMinimized: false).windows
            if let wid = windowId, let exact = onScreen.first(where: { $0.window_id == wid }) {
                return exact
            }
            let byPid = onScreen.filter { $0.pid == pid }
            if let best = bestWindow(in: byPid) { return best }
            let byName = onScreen.filter { matchesQuery(names: [$0.app.lowercased()], queries: queries, exact: true) }
            if let best = bestWindow(in: byName) { return best }
            Thread.sleep(forTimeInterval: 0.08)
        }
        return nil
    }

    private static func openViaLaunchServices(appName: String, bundleURL: URL?) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        if let url = bundleURL {
            proc.arguments = [url.path]
        } else {
            proc.arguments = ["-a", appName]
        }
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            throw DriverError.windowNotFound("Failed to launch/reopen application \"\(appName)\".")
        }
    }

    static func captureFocusState() -> FocusStateDTO {
        let front = NSWorkspace.shared.frontmostApplication
        let frontPid = front.map { Int($0.processIdentifier) }
        var frontWindowId: Int? = nil
        if let fpid = frontPid {
            // Prefer the genuinely focused/main AX window (avoids returning a floating PiP,
            // popover, or other-monitor window that happens to sit first in CGWindowList z-order).
            if Permissions.hasAccessibility(), let fpid32 = Int32(exactly: fpid) {
                let appEl = AXUIElementCreateApplication(fpid32)
                for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
                    var winRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(appEl, attr as CFString, &winRef) == .success,
                       let el = winRef,
                       CFGetTypeID(el) == AXUIElementGetTypeID() {
                        var cgWid: CGWindowID = 0
                        if _AXUIElementGetWindow(el as! AXUIElement, &cgWid) == .success, cgWid > 0 {
                            frontWindowId = Int(cgWid)
                            break
                        }
                    }
                }
            }
            if frontWindowId == nil {
                let onScreen = listWindows(appFilter: nil, includeMinimized: false).windows
                if let topWin = onScreen.first(where: { $0.pid == fpid }) {
                    frontWindowId = topWin.window_id
                }
            }
        }
        let loc = CGEvent(source: nil)?.location
        let cursor = loc.map { PointDTO(x: Double($0.x), y: Double($0.y)) }
        return FocusStateDTO(
            pid: frontPid,
            app: front?.localizedName,
            window_id: frontWindowId,
            cursor: cursor
        )
    }

    static func restoreFocusState(pid: Int?, app: String?, cursor: PointDTO?) -> SimpleOKDTO {
        if let targetPid = pid, let running = NSRunningApplication(processIdentifier: pid_t(targetPid)) {
            DispatchQueue.main.sync {
                _ = running.activate(options: [])
            }
        } else if let appName = app {
            _ = try? focusApp(app: appName, pid: nil, windowId: nil, launch: false)
        }

        if let pt = cursor {
            let cgPt = CGPoint(x: pt.x, y: pt.y)
            SafetyGuard.shared.markSyntheticCursor(cgPt)
            CGWarpMouseCursorPosition(cgPt)
            CGAssociateMouseAndMouseCursorPosition(1)
        }

        return SimpleOKDTO(ok: true, detail: "Restored focus/cursor state")
    }
}

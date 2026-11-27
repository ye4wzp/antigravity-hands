import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum WindowManager {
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

        let needle = appFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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

            if let needle = needle, !needle.isEmpty {
                if !ownerName.lowercased().contains(needle) {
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
            let lower = appName.lowercased()
            let exactMatches = list.filter { $0.app.lowercased() == lower }
            if let best = bestWindow(in: exactMatches) {
                return best
            }
            let partialMatches = list.filter { $0.app.lowercased().contains(lower) }
            if let best = bestWindow(in: partialMatches) {
                return best
            }
            if let running = NSWorkspace.shared.runningApplications.first(where: {
                ($0.localizedName?.lowercased() ?? "") == lower ||
                ($0.localizedName?.lowercased() ?? "").contains(lower)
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

    /// Reliably brings a macOS app/window to front:
    /// 1) Launches the app if not running (when launch=true)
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
            try openViaLaunchServices(appName: appName, bundleURL: nil)
            relaunched = true
            Thread.sleep(forTimeInterval: 0.65)
            target = try resolveWindow(app: appName, pid: nil, windowId: nil)
        }

        guard let running = NSRunningApplication(processIdentifier: pid_t(target.pid)) else {
            throw DriverError.windowNotFound("Process \(target.pid) is no longer running.")
        }

        // Step 1: Unhide & activate
        DispatchQueue.main.sync {
            if running.isHidden {
                running.unhide()
            }
            _ = running.activate(options: [.activateAllWindows])
        }

        // Step 2: Un-minimize & AXRaise via Accessibility API
        if Permissions.hasAccessibility() {
            let appEl = AXUIElementCreateApplication(pid_t(target.pid))
            var windowsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef) == .success,
               let axWindows = windowsRef as? [AXUIElement] {
                for w in axWindows {
                    var minRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(w, kAXMinimizedAttribute as CFString, &minRef) == .success,
                       let isMin = (minRef as? NSNumber)?.boolValue, isMin {
                        AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                        unminimized = true
                    }
                    AXUIElementPerformAction(w, kAXRaiseAction as CFString)
                }
            }
        }

        // Step 3: Wait briefly for window to appear on-screen
        var fresh = waitForOnScreenWindow(pid: target.pid, app: target.app, timeout: 0.35)

        // Step 4: If still no on-screen window (e.g. closed main window like WPS / Finder / Safari),
        // reopen via bundle URL (equivalent to clicking the Dock icon)
        if fresh == nil {
            if let bundleURL = running.bundleURL {
                try? openViaLaunchServices(appName: target.app, bundleURL: bundleURL)
                relaunched = true
                fresh = waitForOnScreenWindow(pid: target.pid, app: target.app, timeout: 0.85)
            }
            DispatchQueue.main.sync {
                _ = running.activate(options: [.activateAllWindows])
            }
        }

        let finalWin = fresh ?? (try? resolveWindow(app: target.app, pid: target.pid, windowId: nil)) ?? target

        return FocusAppResultDTO(
            ok: true,
            app: finalWin.app,
            pid: finalWin.pid,
            window_id: finalWin.window_id > 0 ? finalWin.window_id : nil,
            title: finalWin.title,
            bounds: finalWin.bounds.width > 0 ? finalWin.bounds : nil,
            unminimized: unminimized,
            relaunched: relaunched,
            detail: "Focused \(finalWin.app)\(finalWin.window_id > 0 ? " (#\(finalWin.window_id))" : "")"
        )
    }

    private static func waitForOnScreenWindow(pid: Int, app: String, timeout: TimeInterval) -> WindowInfoDTO? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let onScreen = listWindows(appFilter: nil, includeMinimized: false).windows
            let byPid = onScreen.filter { $0.pid == pid }
            if let best = bestWindow(in: byPid) { return best }
            let byName = onScreen.filter { $0.app.lowercased() == app.lowercased() }
            if let best = bestWindow(in: byName) { return best }
            Thread.sleep(forTimeInterval: 0.08)
        }
        return nil
    }

    private static func openViaLaunchServices(appName: String, bundleURL: URL?) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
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
        let loc = CGEvent(source: nil)?.location
        let cursor = loc.map { PointDTO(x: Double($0.x), y: Double($0.y)) }
        return FocusStateDTO(
            pid: front.map { Int($0.processIdentifier) },
            app: front?.localizedName,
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
            CGWarpMouseCursorPosition(CGPoint(x: pt.x, y: pt.y))
        }

        return SimpleOKDTO(ok: true, detail: "Restored focus/cursor state")
    }
}

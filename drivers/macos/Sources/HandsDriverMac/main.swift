import AppKit
import ApplicationServices
import Darwin
import Foundation

let DRIVER_VERSION = "0.9.0"

func currentProcessRssMb() -> Double? {
    // Prefer task_vm_info.phys_footprint (matches macOS Activity Monitor "Memory" and
    // excludes ~300 MB of read-only shared dyld cache pages counted by resident_size).
    var vmInfo = task_vm_info_data_t()
    var vmCount = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size) / 4
    let vmKerr: kern_return_t = withUnsafeMutablePointer(to: &vmInfo) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(vmCount)) {
            task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &vmCount)
        }
    }
    if vmKerr == KERN_SUCCESS && vmInfo.phys_footprint > 0 {
        return (Double(vmInfo.phys_footprint) / (1024.0 * 1024.0) * 10.0).rounded() / 10.0
    }

    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
    let kerr: kern_return_t = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
            task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
        }
    }
    guard kerr == KERN_SUCCESS else { return nil }
    return (Double(info.resident_size) / (1024.0 * 1024.0) * 10.0).rounded() / 10.0
}
let outputQueue = DispatchQueue(label: "com.antigravity.hands.stdout")
let jsonEncoder: JSONEncoder = {
    let enc = JSONEncoder()
    enc.outputFormatting = []
    return enc
}()

let runDirURL: URL = {
    if let override = ProcessInfo.processInfo.environment["ANTIGRAVITY_HANDS_RUN_DIR"],
       !override.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return URL(fileURLWithPath: override.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    return FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".gemini/antigravity-hands/run", isDirectory: true)
}()

let pidFileURL: URL = {
    let pid = ProcessInfo.processInfo.processIdentifier
    return runDirURL.appendingPathComponent("antigravity-hands-driver-\(pid).pid")
}()

func sweepStalePidFiles() {
    let fm = FileManager.default
    let ownPid = ProcessInfo.processInfo.processIdentifier
    guard let items = try? fm.contentsOfDirectory(at: runDirURL, includingPropertiesForKeys: nil) else {
        return
    }
    for url in items {
        let name = url.lastPathComponent
        guard name.hasPrefix("antigravity-hands-driver-"), name.hasSuffix(".pid") else { continue }
        guard let raw = try? String(contentsOf: url, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
              let pid = Int32(raw), pid > 1, pid != ownPid else {
            if url != pidFileURL { try? fm.removeItem(at: url) }
            continue
        }
        if kill(pid, 0) != 0 && errno == ESRCH {
            try? fm.removeItem(at: url)
        }
    }
}

func registerPidFile() {
    let fm = FileManager.default
    try? fm.createDirectory(at: runDirURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    sweepStalePidFiles()
    let pidStr = "\(ProcessInfo.processInfo.processIdentifier)\n"
    try? pidStr.write(to: pidFileURL, atomically: true, encoding: .utf8)
    try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: pidFileURL.path)
}

func cleanupPidFile() {
    try? FileManager.default.removeItem(at: pidFileURL)
}

func writeRawStdout(_ data: Data) {
    do {
        try FileHandle.standardOutput.write(contentsOf: data)
    } catch {
        // Broken stdout pipe: clean up and exit without crashing with ObjC exception
        cleanupPidFile()
        InputEngine.releaseAllModifiers()
        exit(0)
    }
}

func writeJSONLine<T: Encodable>(_ value: T, fallbackId: String? = nil) {
    outputQueue.sync {
        if let data = try? jsonEncoder.encode(value),
           var str = String(data: data, encoding: .utf8) {
            str.append("\n")
            writeRawStdout(Data(str.utf8))
            return
        }
        if let id = fallbackId {
            let escaped = id.replacingOccurrences(of: "\"", with: "\\\"")
            let errLine = "{\"id\":\"\(escaped)\",\"ok\":false,\"error\":{\"code\":\"internal_error\",\"message\":\"Failed to encode driver JSON response\",\"retryable\":false}}\n"
            writeRawStdout(Data(errLine.utf8))
        }
    }
}

func parseRect(_ any: AnyCodable?) -> RectDTO? {
    guard let dict = any?.dictValue else { return nil }
    func num(_ k: String) -> Double? {
        if let d = dict[k] as? Double { return d }
        if let i = dict[k] as? Int { return Double(i) }
        return nil
    }
    guard let x = num("x"), let y = num("y"), let w = num("width"), let h = num("height") else {
        return nil
    }
    return RectDTO(x: x, y: y, width: w, height: h)
}

func parsePoint(_ any: AnyCodable?) -> PointDTO? {
    guard let dict = any?.dictValue else { return nil }
    func num(_ k: String) -> Double? {
        if let d = dict[k] as? Double { return d }
        if let i = dict[k] as? Int { return Double(i) }
        return nil
    }
    guard let x = num("x"), let y = num("y") else { return nil }
    return PointDTO(x: x, y: y)
}

func handleRequest(_ req: DriverRequest) {
    let p = req.params ?? [:]

    do {
        switch req.method {
        case "health":
            let res = HealthDTO(
                driver: "macos-swift",
                version: DRIVER_VERSION,
                os: "darwin",
                arch: Permissions.archString(),
                os_version: Permissions.osVersionString(),
                permissions: PermissionsDTO(
                    accessibility: Permissions.hasAccessibility(),
                    screen_recording: Permissions.hasScreenRecording()
                ),
                capabilities: [
                    "ax_tree",
                    "background_ax",
                    "background_pid_input",
                    "background_window_input",
                    "window_screenshot",
                    "som_annotate",
                    "vision_ocr",
                    "lossless_clipboard",
                    "hud_glow",
                    "click_pulse",
                    "esc_abort",
                    "mouse_yield",
                    "sigusr1_stop",
                    "smart_unminimize",
                    "blank_frame_guard",
                    "native_repeat",
                    "screencapturekit_in_memory"
                ],
                emergency_stopped: SafetyGuard.shared.isStopped(),
                rss_mb: currentProcessRssMb(),
                sck_circuit_open: CaptureAndOCR.isSckCircuitOpen()
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "reset_stop":
            SafetyGuard.shared.reset()
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: SimpleOKDTO(ok: true, detail: "Emergency stop reset")))

        case "list_windows":
            let res = WindowManager.listWindows(
                appFilter: p["app"]?.stringValue,
                includeMinimized: p["include_minimized"]?.boolValue ?? false
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "ax_snapshot":
            let res = try AccessibilityEngine.takeSnapshot(
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue,
                maxDepth: p["max_depth"]?.intValue ?? 20,
                maxNodes: p["max_nodes"]?.intValue ?? 200,
                includeMenubar: p["include_menubar"]?.boolValue ?? false
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "screenshot":
            let res = try CaptureAndOCR.screenshot(
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue,
                maxWidth: p["max_width"]?.intValue ?? 1024,
                format: p["format"]?.stringValue ?? "jpeg",
                annotate: p["annotate"]?.boolValue ?? false,
                languages: p["languages"]?.stringArrayValue ?? ["zh-Hans", "zh-Hant", "en-US"]
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "ocr":
            let res = try CaptureAndOCR.ocr(
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue,
                languages: p["languages"]?.stringArrayValue ?? ["zh-Hans", "zh-Hant", "en-US"]
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "ax_action":
            guard let pid = p["pid"]?.intValue,
                  let path = p["path"]?.intArrayValue,
                  let action = p["action"]?.stringValue else {
                throw DriverError.internalError("ax_action requires pid, path, and action")
            }
            let res = try AccessibilityEngine.performAction(
                pid: pid,
                windowId: p["window_id"]?.intValue,
                path: path,
                action: action,
                value: p["value"]?.stringValue
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "click":
            guard let x = p["x"]?.doubleValue, let y = p["y"]?.doubleValue else {
                throw DriverError.internalError("click requires x and y")
            }
            let bgTarget = try InputEngine.resolveBackgroundTarget(
                background: p["background"]?.boolValue ?? false,
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue
            )
            let res = try InputEngine.click(
                x: x,
                y: y,
                button: p["button"]?.stringValue ?? "left",
                clickCount: p["click_count"]?.intValue ?? 1,
                restoreCursor: p["restore_cursor"]?.boolValue ?? false,
                backgroundTarget: bgTarget
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "move_mouse":
            guard let x = p["x"]?.doubleValue, let y = p["y"]?.doubleValue else {
                throw DriverError.internalError("move_mouse requires x and y")
            }
            let res = try InputEngine.moveMouse(x: x, y: y)
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "drag":
            guard let x1 = p["x1"]?.doubleValue, let y1 = p["y1"]?.doubleValue,
                  let x2 = p["x2"]?.doubleValue, let y2 = p["y2"]?.doubleValue else {
                throw DriverError.internalError("drag requires x1, y1, x2, y2")
            }
            let bgTarget = try InputEngine.resolveBackgroundTarget(
                background: p["background"]?.boolValue ?? false,
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue
            )
            let res = try InputEngine.drag(
                x1: x1, y1: y1, x2: x2, y2: y2,
                durationMs: p["duration_ms"]?.intValue ?? 250,
                backgroundTarget: bgTarget
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "scroll":
            guard let x = p["x"]?.doubleValue, let y = p["y"]?.doubleValue else {
                throw DriverError.internalError("scroll requires x and y")
            }
            let bgTarget = try InputEngine.resolveBackgroundTarget(
                background: p["background"]?.boolValue ?? false,
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue
            )
            let res = try InputEngine.scroll(
                x: x,
                y: y,
                deltaX: p["delta_x"]?.intValue ?? 0,
                deltaY: p["delta_y"]?.intValue ?? -120,
                repeatCount: p["repeat"]?.intValue ?? 1,
                delayMs: p["delay_ms"]?.intValue ?? 35,
                backgroundTarget: bgTarget
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "type_text":
            guard let text = p["text"]?.stringValue else {
                throw DriverError.internalError("type_text requires string text")
            }
            let bgTarget = try InputEngine.resolveBackgroundTarget(
                background: p["background"]?.boolValue ?? false,
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue
            )
            let res = try InputEngine.typeText(
                text: text,
                method: p["method"]?.stringValue ?? "auto",
                clearFirst: p["clear_first"]?.boolValue ?? false,
                backgroundTarget: bgTarget
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "press_key":
            guard let key = p["key"]?.stringValue else {
                throw DriverError.internalError("press_key requires key")
            }
            let bgTarget = try InputEngine.resolveBackgroundTarget(
                background: p["background"]?.boolValue ?? false,
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue
            )
            let res = try InputEngine.pressKey(
                key: key,
                modifiers: p["modifiers"]?.stringArrayValue ?? [],
                repeatCount: p["repeat"]?.intValue ?? 1,
                delayMs: p["delay_ms"]?.intValue ?? 35,
                backgroundTarget: bgTarget
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "hotkey":
            let keys = p["keys"]?.stringArrayValue ?? []
            let bgTarget = try InputEngine.resolveBackgroundTarget(
                background: p["background"]?.boolValue ?? false,
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                windowId: p["window_id"]?.intValue
            )
            let res = try InputEngine.hotkey(
                keys: keys,
                repeatCount: p["repeat"]?.intValue ?? 1,
                delayMs: p["delay_ms"]?.intValue ?? 40,
                backgroundTarget: bgTarget
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "focus_app":
            let res = try WindowManager.focusApp(
                app: p["app"]?.stringValue,
                pid: p["pid"]?.intValue,
                windowId: p["window_id"]?.intValue,
                launch: p["launch"]?.boolValue ?? true
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "capture_focus_state":
            let res = WindowManager.captureFocusState()
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "restore_focus_state":
            let res = WindowManager.restoreFocusState(
                pid: p["pid"]?.intValue,
                app: p["app"]?.stringValue,
                cursor: parsePoint(p["cursor"])
            )
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: res))

        case "hud_show":
            let bounds = parseRect(p["bounds"])
            let status = p["status"]?.stringValue ?? "Working..."
            let state = p["state"]?.stringValue ?? "working"
            let allowMouseYield = p["allow_mouse_yield"]?.boolValue ?? true
            DispatchQueue.main.sync {
                HudOverlayController.shared.show(
                    bounds: bounds,
                    status: status,
                    state: state,
                    allowMouseYield: allowMouseYield
                )
            }
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: SimpleOKDTO(ok: true, detail: "HUD shown")))

        case "hud_hide":
            DispatchQueue.main.sync {
                HudOverlayController.shared.hide()
            }
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: SimpleOKDTO(ok: true, detail: "HUD hidden")))

        case "release_keys":
            InputEngine.releaseAllModifiers()
            DispatchQueue.main.sync {
                HudOverlayController.shared.hide()
            }
            writeJSONLine(DriverSuccessEnvelope(id: req.id, result: SimpleOKDTO(ok: true, detail: "Released modifiers & hid HUD")))

        default:
            throw DriverError.unsupported("Unknown method: \(req.method)")
        }
    } catch let err as DriverError {
        writeJSONLine(DriverErrorEnvelope(id: req.id, error: err.payload))
    } catch {
        writeJSONLine(DriverErrorEnvelope(
            id: req.id,
            error: DriverErrorPayload(code: "internal_error", message: error.localizedDescription, retryable: false)
        ))
    }
}

// Bootstrap AppKit in accessory mode (no Dock icon) so HUD windows & on-demand Esc monitors work seamlessly.
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// Apply 1.5s AX messaging timeout process-wide (per-element timeouts do not propagate to child AXUIElements).
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.5)

// Ignore SIGPIPE so abrupt client exits are handled cleanly via write error rather than SIGPIPE termination.
signal(SIGPIPE, SIG_IGN)

// Install signal handlers BEFORE writing the PID file to eliminate any startup race.
signal(SIGUSR1, SIG_IGN)
let sigusr1Source = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
sigusr1Source.setEventHandler {
    // Latch emergency stop when an active task is running so in-flight input loops abort immediately.
    SafetyGuard.shared.triggerEmergencyStop(reason: "SIGUSR1 stop")
    InputEngine.releaseAllModifiers()
    if !SafetyGuard.shared.isStopped() {
        HudOverlayController.shared.hide()
    }
}
sigusr1Source.resume()

// Clean up PID file, HUD, and modifiers cleanly when terminated by SIGTERM/SIGINT.
signal(SIGTERM, SIG_IGN)
let sigtermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigtermSource.setEventHandler {
    cleanupPidFile()
    InputEngine.releaseAllModifiers()
    HudOverlayController.shared.hide()
    NSApp.terminate(nil)
}
sigtermSource.resume()

signal(SIGINT, SIG_IGN)
let sigintSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigintSource.setEventHandler {
    cleanupPidFile()
    InputEngine.releaseAllModifiers()
    HudOverlayController.shared.hide()
    NSApp.terminate(nil)
}
sigintSource.resume()
registerPidFile()

let stdinQueue = DispatchQueue(label: "com.antigravity.hands.stdin")
stdinQueue.async {
    let decoder = JSONDecoder()
    while let line = readLine(strippingNewline: true) {
        autoreleasepool {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { return }
            guard let data = trimmed.data(using: .utf8),
                  let req = try? decoder.decode(DriverRequest.self, from: data) else {
                fputs("[antigravity-hands] Invalid JSON request line\n", stderr)
                return
            }
            handleRequest(req)
        }
    }

    cleanupPidFile()
    InputEngine.releaseAllModifiers()
    DispatchQueue.main.async {
        HudOverlayController.shared.hide()
        NSApp.terminate(nil)
    }
}

app.run()

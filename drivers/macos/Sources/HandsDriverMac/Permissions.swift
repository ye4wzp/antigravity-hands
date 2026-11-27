import ApplicationServices
import CoreGraphics
import Foundation

enum Permissions {
    static func hasAccessibility() -> Bool {
        AXIsProcessTrusted()
    }

    static func hasScreenRecording() -> Bool {
        CGPreflightScreenCaptureAccess()
    }

    static func osVersionString() -> String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    }

    static func archString() -> String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x86_64"
        #else
        return "unknown"
        #endif
    }

    static func requireAccessibility() throws {
        if !hasAccessibility() {
            throw DriverError.permissionDenied(
                "macOS Accessibility permission is not granted. Enable your terminal or Antigravity in System Settings -> Privacy & Security -> Accessibility, then restart."
            )
        }
    }

    static func requireScreenRecording() throws {
        if !hasScreenRecording() {
            throw DriverError.permissionDenied(
                "macOS Screen Recording permission is not granted. Enable your terminal or Antigravity in System Settings -> Privacy & Security -> Screen & System Audio Recording, then restart."
            )
        }
    }
}

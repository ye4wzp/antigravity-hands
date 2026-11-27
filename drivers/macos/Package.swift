// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "HandsDriverMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(
            name: "antigravity-hands-driver-macos",
            targets: ["HandsDriverMac"]
        )
    ],
    targets: [
        .executableTarget(
            name: "HandsDriverMac",
            path: "Sources/HandsDriverMac",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("Vision")
            ]
        )
    ]
)

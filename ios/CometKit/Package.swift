// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "CometKit",
    platforms: [
        .iOS(.v26),
        .macOS(.v15),
    ],
    products: [
        .library(
            name: "CometKit",
            targets: ["CometKit"]
        ),
        .library(
            name: "CometPush",
            targets: ["CometPush"]
        ),
    ],
    targets: [
        .target(
            name: "CometKit",
            dependencies: ["CometPush"],
            path: "Sources/CometKit"
        ),
        // The notification service extension loads only this, since iOS gives it little memory.
        .target(
            name: "CometPush",
            path: "Sources/CometPush"
        ),
        .testTarget(
            name: "CometKitTests",
            dependencies: ["CometKit", "CometPush"],
            path: "Tests/CometKitTests"
        ),
    ]
)

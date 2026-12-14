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
    ],
    targets: [
        .target(
            name: "CometKit",
            path: "Sources/CometKit"
        ),
        .testTarget(
            name: "CometKitTests",
            dependencies: ["CometKit"],
            path: "Tests/CometKitTests"
        ),
    ]
)

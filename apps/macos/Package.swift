// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Sisyphus",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "Sisyphus", targets: ["Sisyphus"]),
        .library(name: "SisyphusViews", targets: ["SisyphusCore", "SisyphusViews"]),
    ],
    targets: [
        // Everything that works without a window: starting the command, reading its progress, remembering runs.
        .target(name: "SisyphusCore"),
        .target(name: "SisyphusViews", dependencies: ["SisyphusCore"]),
        .executableTarget(name: "Sisyphus", dependencies: ["SisyphusCore", "SisyphusViews"]),
        .testTarget(name: "SisyphusCoreTests", dependencies: ["SisyphusCore"]),
    ]
)

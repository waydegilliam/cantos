// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "Cantos",
    platforms: [.macOS(.v15)],
    targets: [
        .executableTarget(name: "Cantos")
    ]
)

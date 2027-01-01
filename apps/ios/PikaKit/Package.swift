// swift-tools-version: 6.4
import PackageDescription

let package = Package(
    name: "PikaKit",
    platforms: [.iOS(.v27), .macOS(.v15)],
    products: [
        .library(name: "PikaKit", targets: ["PikaKit"]),
    ],
    targets: [
        .target(name: "PikaKit", path: "Sources/PikaKit"),
        .testTarget(name: "PikaKitTests", dependencies: ["PikaKit"], path: "Tests"),
    ]
)

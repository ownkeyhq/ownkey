// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Ownkey",
    platforms: [.macOS(.v12), .iOS(.v15)],
    products: [.library(name: "Ownkey", targets: ["Ownkey"])],
    targets: [
        .target(name: "Ownkey"),
        .testTarget(name: "OwnkeyTests", dependencies: ["Ownkey"]),
    ]
)

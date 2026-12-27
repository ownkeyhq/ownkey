// swift-tools-version: 5.9
// SPDX-License-Identifier: MIT
import PackageDescription

let package = Package(
    name: "Ownkey",
    platforms: [.macOS(.v12), .iOS(.v15)],
    products: [.library(name: "Ownkey", targets: ["Ownkey"])],
    targets: [
        .target(name: "Ownkey", path: "sdks/swift/Sources/Ownkey"),
        .testTarget(name: "OwnkeyTests", dependencies: ["Ownkey"], path: "sdks/swift/Tests/OwnkeyTests"),
    ]
)

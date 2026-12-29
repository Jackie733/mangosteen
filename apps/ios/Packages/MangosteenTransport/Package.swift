// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MangosteenTransport",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "MangosteenTransport", targets: ["MangosteenTransport"]),
    ],
    dependencies: [
        .package(path: "../MangosteenCrypto"),
        .package(path: "../MangosteenProtocol"),
    ],
    targets: [
        .target(
            name: "MangosteenTransport",
            dependencies: ["MangosteenCrypto", "MangosteenProtocol"]
        ),
        .testTarget(
            name: "MangosteenTransportTests",
            dependencies: ["MangosteenTransport", "MangosteenProtocol"]
        ),
    ]
)

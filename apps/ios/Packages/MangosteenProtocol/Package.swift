// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MangosteenProtocol",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "MangosteenProtocol", targets: ["MangosteenProtocol"]),
    ],
    dependencies: [
        .package(path: "../MangosteenCrypto"),
    ],
    targets: [
        .target(
            name: "MangosteenProtocol",
            dependencies: ["MangosteenCrypto"]
        ),
        .testTarget(
            name: "MangosteenProtocolTests",
            dependencies: ["MangosteenProtocol"]
        ),
    ]
)

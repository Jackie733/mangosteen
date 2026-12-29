// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MangosteenStore",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "MangosteenStore", targets: ["MangosteenStore"]),
    ],
    dependencies: [
        .package(path: "../MangosteenProtocol"),
    ],
    targets: [
        .target(
            name: "MangosteenStore",
            dependencies: ["MangosteenProtocol"]
        ),
        .testTarget(
            name: "MangosteenStoreTests",
            dependencies: ["MangosteenStore"]
        ),
    ]
)

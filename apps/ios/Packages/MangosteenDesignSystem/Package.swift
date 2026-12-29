// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MangosteenDesignSystem",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "MangosteenDesignSystem", targets: ["MangosteenDesignSystem"]),
    ],
    targets: [
        .target(name: "MangosteenDesignSystem"),
    ]
)

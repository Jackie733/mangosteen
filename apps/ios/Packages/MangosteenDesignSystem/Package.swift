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
    dependencies: [
        .package(url: "https://github.com/apple/swift-markdown.git", from: "0.7.0"),
    ],
    targets: [
        .target(
            name: "MangosteenDesignSystem",
            dependencies: [
                .product(name: "Markdown", package: "swift-markdown"),
            ]
        ),
        .testTarget(
            name: "MangosteenDesignSystemTests",
            dependencies: ["MangosteenDesignSystem"]
        ),
    ]
)

// swift-tools-version: 6.0
import PackageDescription

var dependencies: [Package.Dependency] = []
var targetDependencies: [Target.Dependency] = []

#if os(Linux)
dependencies.append(
    .package(url: "https://github.com/apple/swift-crypto.git", from: "3.10.0")
)
targetDependencies.append(
    .product(name: "Crypto", package: "swift-crypto")
)
#endif

let package = Package(
    name: "MangosteenCrypto",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "MangosteenCrypto", targets: ["MangosteenCrypto"]),
    ],
    dependencies: dependencies,
    targets: [
        .target(
            name: "MangosteenCrypto",
            dependencies: targetDependencies
        ),
        .testTarget(
            name: "MangosteenCryptoTests",
            dependencies: ["MangosteenCrypto"],
            resources: [
                .copy("Fixtures"),
            ]
        ),
    ]
)

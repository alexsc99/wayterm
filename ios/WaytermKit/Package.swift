// swift-tools-version:6.1
import PackageDescription

let package = Package(
    name: "WaytermKit",
    defaultLocalization: "de",
    // macOS is only there for the tests, which run without a simulator.
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "WaytermCore", targets: ["WaytermCore"]),
        .library(name: "WaytermUI", targets: ["WaytermUI"]),
    ],
    dependencies: [
        .package(path: "../Vendor/swift-nio-ssh"),
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.81.0"),
        .package(url: "https://github.com/apple/swift-nio-transport-services.git", from: "1.28.1"),
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", exact: "1.99.6"),
    ],
    targets: [
        .target(name: "CBcryptPBKDF"),
        .target(
            name: "WaytermCore",
            dependencies: [
                "CBcryptPBKDF",
                .product(name: "NIOSSH", package: "swift-nio-ssh"),
                .product(name: "NIOCore", package: "swift-nio"),
                .product(name: "NIOFoundationCompat", package: "swift-nio"),
                .product(name: "NIOTransportServices", package: "swift-nio-transport-services"),
            ]
        ),
        .target(
            name: "WaytermUI",
            dependencies: ["WaytermCore", .product(name: "SwiftTerm", package: "SwiftTerm")]
        ),
        .testTarget(name: "WaytermCoreTests", dependencies: ["WaytermCore", "WaytermUI"], exclude: ["login-server.cjs"]),
        .testTarget(
            name: "WaytermUITests",
            dependencies: ["WaytermUI", .product(name: "SwiftTerm", package: "SwiftTerm")]
        ),
    ]
)

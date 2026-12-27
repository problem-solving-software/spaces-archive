// swift-tools-version: 6.2

import PackageDescription

let package = Package(
    name: "SpacesXPCSecurity",
    platforms: [.macOS("27.0")],
    products: [
        .library(name: "SpacesXPCSecurity", targets: ["SpacesXPCSecurity"]),
    ],
    targets: [
        .target(
            name: "SpacesXPCSecurity",
            publicHeadersPath: "include",
            linkerSettings: [
                .linkedFramework("Security"),
                .linkedLibrary("bsm"),
            ]
        ),
        .testTarget(
            name: "SpacesXPCSecurityTests",
            dependencies: ["SpacesXPCSecurity"]
        ),
    ]
)

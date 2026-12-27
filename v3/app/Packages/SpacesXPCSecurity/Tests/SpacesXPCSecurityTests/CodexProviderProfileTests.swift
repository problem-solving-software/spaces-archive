import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

@Suite("Codex provider profile layout")
struct CodexProviderProfileTests {
    @Test("accepts only the exact private canonical layout")
    func exactPrivateLayout() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }

        for directory in [fixture.profile, fixture.codexHome, fixture.temporary] {
            let attributes = try FileManager.default.attributesOfItem(
                atPath: directory.path
            )
            #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700)
            #expect((attributes[.ownerAccountID] as? NSNumber)?.uint32Value == geteuid())
        }
        #expect(fixture.validate() == EX_OK)

        try FileManager.default.setAttributes(
            [.posixPermissions: 0o755],
            ofItemAtPath: fixture.codexHome.path
        )
        #expect(fixture.validate() != EX_OK)
    }

    @Test("rejects symlinked state and temporary directories")
    func symlinkRejection() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let linkedRoot = fixture.root.appendingPathComponent("linked", isDirectory: true)
        try FileManager.default.createSymbolicLink(
            at: linkedRoot,
            withDestinationURL: fixture.profile
        )
        let linkedTemporary = linkedRoot.appendingPathComponent("tmp", isDirectory: true)
        #expect(
            linkedRoot.path.withCString { home in
                linkedTemporary.path.withCString { temporary in
                    spaces_validate_codex_provider_profile_layout(home, temporary)
                }
            } != EX_OK
        )

        try FileManager.default.removeItem(at: fixture.temporary)
        try FileManager.default.createSymbolicLink(
            at: fixture.temporary,
            withDestinationURL: fixture.codexHome
        )
        #expect(fixture.validate() != EX_OK)
    }

    @Test("rejects a temporary directory outside the selected profile")
    func changedTemporaryDirectory() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let outside = fixture.root.appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(
            at: outside,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        #expect(
            fixture.profile.path.withCString { home in
                outside.path.withCString { temporary in
                    spaces_validate_codex_provider_profile_layout(home, temporary)
                }
            } != EX_OK
        )
    }

    @Test("keeps legacy and live profile validation distinct")
    func distinctLegacyAndLiveProfiles() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }

        var record = passwd()
        var result: UnsafeMutablePointer<passwd>?
        var buffer = [CChar](repeating: 0, count: 16_384)
        let lookup = getpwuid_r(geteuid(), &record, &buffer, buffer.count, &result)
        #expect(lookup == 0)
        let home = try #require(result?.pointee.pw_dir).withMemoryRebound(
            to: CChar.self,
            capacity: 1
        ) { String(cString: $0) }

        #expect(
            fixture.profile.path.withCString { providerHome in
                fixture.temporary.path.withCString { temporary in
                    spaces_validate_codex_live_provider_profile_layout(
                        providerHome,
                        temporary
                    )
                }
            } == EX_OK
        )
        #expect(
            home.withCString { providerHome in
                "/private/tmp".withCString { temporary in
                    spaces_validate_codex_provider_profile_layout(
                        providerHome,
                        temporary
                    )
                }
            } != EX_OK
        )
        #expect(
            home.withCString { providerHome in
                "/private/tmp".withCString { temporary in
                    spaces_validate_codex_live_provider_profile_layout(
                        providerHome,
                        temporary
                    )
                }
            } != EX_OK
        )
        #expect(fixture.validate() == EX_OK)
    }
}

private struct Fixture {
    let root: URL
    let profile: URL
    let codexHome: URL
    let temporary: URL

    init() throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(FileManager.default.temporaryDirectory.path, &resolved) != nil else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        let end = resolved.firstIndex(of: 0) ?? resolved.endIndex
        root = URL(
            fileURLWithPath: String(
                decoding: resolved[..<end].map { UInt8(bitPattern: $0) },
                as: UTF8.self
            ),
            isDirectory: true
        )
            .appendingPathComponent(
                "spaces-codex-profile-\(UUID().uuidString)",
                isDirectory: true
            )
        profile = root.appendingPathComponent("default-v1", isDirectory: true)
        codexHome = profile.appendingPathComponent(".codex", isDirectory: true)
        temporary = profile.appendingPathComponent("tmp", isDirectory: true)
        for directory in [root, profile, codexHome, temporary] {
            try FileManager.default.createDirectory(
                at: directory,
                withIntermediateDirectories: false,
                attributes: [.posixPermissions: 0o700]
            )
            guard chmod(directory.path, 0o700) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
        }
    }

    func validate() -> Int32 {
        profile.path.withCString { home in
            temporary.path.withCString { temporary in
                spaces_validate_codex_provider_profile_layout(home, temporary)
            }
        }
    }

    func remove() {
        try? FileManager.default.removeItem(at: root)
    }
}

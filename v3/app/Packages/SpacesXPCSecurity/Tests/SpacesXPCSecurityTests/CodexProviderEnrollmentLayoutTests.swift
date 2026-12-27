import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

@Suite("Codex provider enrollment layout")
struct CodexProviderEnrollmentLayoutTests {
    @Test("classifies absent, safe-empty partial, nonempty partial, and ready layouts")
    func layoutStates() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }

        #expect(fixture.state() == SPACES_CODEX_PROFILE_ABSENT)
        try fixture.mkdir(fixture.profile)
        #expect(fixture.state() == SPACES_CODEX_PROFILE_PARTIAL)
        try fixture.mkdir(fixture.codexHome)
        #expect(fixture.state() == SPACES_CODEX_PROFILE_PARTIAL)
        try Data([1]).write(to: fixture.codexHome.appendingPathComponent("auth.json"))
        #expect(fixture.state() == SPACES_CODEX_PROFILE_UNSAFE)
        try FileManager.default.removeItem(at: fixture.codexHome.appendingPathComponent("auth.json"))
        try fixture.mkdir(fixture.temporary)
        #expect(fixture.state() == SPACES_CODEX_PROFILE_READY)
    }

    @Test("rejects wrong mode and wrong expected owner")
    func ownershipAndMode() throws {
        let fixture = try EnrollmentFixture(ready: true)
        defer { fixture.remove() }

        #expect(fixture.state(expectedOwner: geteuid() &+ 1) == SPACES_CODEX_PROFILE_UNSAFE)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o755], ofItemAtPath: fixture.codexHome.path
        )
        #expect(fixture.state() == SPACES_CODEX_PROFILE_UNSAFE)
    }

    @Test("rejects a symlink in every selectable component")
    func everySymlinkComponent() throws {
        for component in 0..<3 {
            let fixture = try EnrollmentFixture(ready: true)
            defer { fixture.remove() }
            let targets = [fixture.profile, fixture.codexHome, fixture.temporary]
            let target = targets[component]
            let replacement = fixture.parent.appendingPathComponent("replacement-\(component)")
            try fixture.mkdir(replacement)
            try FileManager.default.removeItem(at: target)
            try FileManager.default.createSymbolicLink(at: target, withDestinationURL: replacement)
            #expect(fixture.state() == SPACES_CODEX_PROFILE_UNSAFE)
        }

        let fixture = try EnrollmentFixture(ready: true)
        defer { fixture.remove() }
        let linkedParent = fixture.root.appendingPathComponent("linked-parent")
        try FileManager.default.createSymbolicLink(at: linkedParent, withDestinationURL: fixture.parent)
        let linkedProfile = linkedParent.appendingPathComponent("default-v1")
        #expect(
            linkedProfile.path.withCString {
                spaces_codex_provider_profile_state_for_testing($0, geteuid())
            } == SPACES_CODEX_PROFILE_UNSAFE
        )
    }

    @Test("creates only the three empty 0700 directories and revalidates after creation")
    func provisionAndRevalidate() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }

        #expect(fixture.prepare() == SPACES_CODEX_PROFILE_READY)
        #expect(Set(try FileManager.default.contentsOfDirectory(atPath: fixture.parent.path)) == ["default-v1"])
        #expect(Set(try FileManager.default.contentsOfDirectory(atPath: fixture.profile.path)) == [".codex", "tmp"])
        #expect(try FileManager.default.contentsOfDirectory(atPath: fixture.codexHome.path).isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: fixture.temporary.path).isEmpty)
        for directory in [fixture.profile, fixture.codexHome, fixture.temporary] {
            let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
            #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700)
        }

        let raced = try EnrollmentFixture()
        defer { raced.remove() }
        let result = raced.profile.path.withCString { path in
            spaces_prepare_codex_provider_profile_layout_for_testing(
                path, geteuid(), { rawPath, _ in chmod(rawPath, 0o755) }, nil
            )
        }
        #expect(result == SPACES_CODEX_PROFILE_UNSAFE)
    }

    @Test("resolves only the fixed dedicated ProviderState root")
    func fixedResolver() throws {
        let fixture = try EnrollmentFixture()
        let root = fixture.root
        defer { fixture.remove() }
        let parent = root.appendingPathComponent(
            "Library/Application Support/Spaces/ProviderState/Codex", isDirectory: true
        )
        try FileManager.default.createDirectory(
            at: parent, withIntermediateDirectories: true,
            attributes: [.posixPermissions: NSNumber(value: 0o700)]
        )
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        let resolved = root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing(
                $0, geteuid(), true, &providerHome, &temporary
            )
        }
        defer { free(providerHome); free(temporary) }
        #expect(resolved)
        let resolvedHome = try #require(providerHome)
        let resolvedTemporary = try #require(temporary)
        #expect(String(cString: resolvedHome) == parent.appendingPathComponent("default-v1").path)
        #expect(String(cString: resolvedTemporary) == parent.appendingPathComponent("default-v1/tmp").path)
        #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent(".codex").path))
    }

    @Test("production bootstrap provisions missing ancestors before inspecting the profile")
    func resolvedBootstrapCreatesFreshProfile() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }
        try fixture.createCanonicalApplicationSupport()
        let result = fixture.root.path.withCString {
            spaces_prepare_resolved_codex_profile_at_for_testing($0, geteuid())
        }
        #expect(result.state == SPACES_CODEX_PROFILE_BOOTSTRAP_READY)
        let profile = fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState/Codex/default-v1")
        #expect(profile.path.withCString { spaces_codex_provider_profile_state_for_testing($0, geteuid()) } == SPACES_CODEX_PROFILE_READY)
    }

    @Test("setup refuses a symlink inside the user-home path before creating private ancestors")
    func intermediateHomeLinkRefused() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }
        let home = fixture.root.appendingPathComponent("home")
        try FileManager.default.createDirectory(at: home.appendingPathComponent("Library/Application Support"),
            withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let link = fixture.root.appendingPathComponent("alias")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fixture.root)
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        defer { free(providerHome); free(temporary) }
        #expect(!link.appendingPathComponent("home").path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid(), true, &providerHome, &temporary)
        })
        #expect(!FileManager.default.fileExists(atPath: home.appendingPathComponent("Library/Application Support/Spaces").path))
    }

    @Test("explicit resolver creates the fixed private ancestors on a fresh home")
    func freshHomeCreatesAncestors() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }
        try fixture.createCanonicalApplicationSupport()
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        let resolved = fixture.root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid(), true, &providerHome, &temporary)
        }
        defer { free(providerHome); free(temporary) }
        #expect(resolved)
        let setup = fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState/Codex")
        #expect(FileManager.default.fileExists(atPath: setup.path))
        for directory in [
            fixture.root.appendingPathComponent("Library/Application Support/Spaces"),
            fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState"), setup
        ] {
            let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
            #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700)
        }
    }

    @Test("read-only resolution does not create missing ancestors and rejects an unsafe ancestor")
    func freshHomeReadOnlyAndUnsafe() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        #expect(!fixture.root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid(), false, &providerHome, &temporary)
        })
        #expect(!FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent("Library").path))
        let library = fixture.root.appendingPathComponent("Library")
        try FileManager.default.createDirectory(at: library, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.removeItem(at: library)
        try FileManager.default.createSymbolicLink(at: library,
                                                   withDestinationURL: fixture.root)
        #expect(!fixture.root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid(), true, &providerHome, &temporary)
        })
    }

    @Test("new ancestor setup refuses wrong owner and mode without repair")
    func newAncestorOwnerAndModeRefused() throws {
        let fixture = try EnrollmentFixture()
        defer { fixture.remove() }
        try fixture.createCanonicalApplicationSupport()
        let spaces = fixture.root.appendingPathComponent("Library/Application Support/Spaces")
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        defer { free(providerHome); free(temporary) }
        #expect(!fixture.root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid() &+ 1, true, &providerHome, &temporary)
        })
        #expect(!FileManager.default.fileExists(atPath: spaces.path))
        try FileManager.default.createDirectory(at: spaces, withIntermediateDirectories: false)
        #expect(chmod(spaces.path, 0o755) == 0)
        #expect(!fixture.root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid(), true, &providerHome, &temporary)
        })
        let attributes = try FileManager.default.attributesOfItem(atPath: spaces.path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o755)
        #expect(!FileManager.default.fileExists(atPath: spaces.appendingPathComponent("ProviderState").path))
    }

    @Test("an existing ready profile keeps its prior ancestor admission")
    func readyProfileKeepsPriorAncestorAdmission() throws {
        let fixture = try EnrollmentFixture(); defer { fixture.remove() }
        try fixture.createCanonicalApplicationSupport()
        let providerRoot = fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState/Codex")
        let profile = providerRoot.appendingPathComponent("default-v1")
        try FileManager.default.createDirectory(at: profile.appendingPathComponent(".codex"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: profile.appendingPathComponent("tmp"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let spaces = fixture.root.appendingPathComponent("Library/Application Support/Spaces")
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: spaces.path)
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        #expect(fixture.root.path.withCString {
            spaces_resolve_codex_provider_profile_at_for_testing($0, geteuid(), true, &providerHome, &temporary)
        })
        free(providerHome); free(temporary)
    }
}

private struct EnrollmentFixture {
    let root: URL
    let parent: URL
    let profile: URL
    let codexHome: URL
    let temporary: URL

    init(ready: Bool = false) throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(FileManager.default.temporaryDirectory.path, &resolved) != nil else {
            throw POSIXError(.EIO)
        }
        let resolvedBytes = resolved.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
        root = URL(fileURLWithPath: String(decoding: resolvedBytes, as: UTF8.self), isDirectory: true).appendingPathComponent(
            "spaces-enrollment-profile-\(UUID().uuidString)", isDirectory: true
        )
        parent = root.appendingPathComponent("ProviderState/Codex", isDirectory: true)
        profile = parent.appendingPathComponent("default-v1", isDirectory: true)
        codexHome = profile.appendingPathComponent(".codex", isDirectory: true)
        temporary = profile.appendingPathComponent("tmp", isDirectory: true)
        try FileManager.default.createDirectory(
            at: parent, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        if ready {
            for directory in [profile, codexHome, temporary] { try mkdir(directory) }
        }
    }

    func mkdir(_ url: URL) throws {
        try FileManager.default.createDirectory(
            at: url, withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        guard chmod(url.path, 0o700) == 0 else { throw POSIXError(.EIO) }
    }

    func state(expectedOwner: uid_t = geteuid()) -> spaces_codex_profile_state_t {
        profile.path.withCString {
            spaces_codex_provider_profile_state_for_testing($0, expectedOwner)
        }
    }

    func prepare() -> spaces_codex_profile_state_t {
        profile.path.withCString { spaces_prepare_codex_provider_profile_layout($0) }
    }

    func remove() { try? FileManager.default.removeItem(at: root) }

    func createCanonicalApplicationSupport() throws {
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("Library/Application Support"),
            withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
}

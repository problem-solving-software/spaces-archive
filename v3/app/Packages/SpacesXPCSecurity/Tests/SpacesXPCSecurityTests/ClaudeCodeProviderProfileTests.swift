import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

@Suite("Claude Code provider profile layout")
struct ClaudeCodeProviderProfileTests {
    @Test("classifies absent, partial, unsafe, and ready layouts")
    func classificationMatrix() throws {
        let fixture = try Fixture(); defer { fixture.remove() }
        #expect(fixture.state() == .init(rawValue: 0))
        try fixture.mkdir(fixture.profile)
        #expect(fixture.state() == .init(rawValue: 1))
        try fixture.mkdir(fixture.store)
        try Data([1]).write(to: fixture.store.appendingPathComponent("credentials"))
        #expect(fixture.state() == .init(rawValue: 2))
        try FileManager.default.removeItem(at: fixture.store.appendingPathComponent("credentials"))
        try fixture.mkdir(fixture.temporary)
        #expect(fixture.state() == .init(rawValue: 3))
    }

    @Test("rejects unsafe owner, mode, symlink, ancestor, and extra child")
    func unsafeMatrix() throws {
        let base = try Fixture(); defer { base.remove() }
        try base.mkdir(base.profile); try base.mkdir(base.store); try base.mkdir(base.temporary)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: base.profile.path)
        #expect(base.state() == .init(rawValue: 2))

        let mode = try Fixture(); defer { mode.remove() }
        try mode.mkdir(mode.profile); try mode.mkdir(mode.store); try mode.mkdir(mode.temporary)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: mode.store.path)
        #expect(mode.state() == .init(rawValue: 2))

        let link = try Fixture(); defer { link.remove() }
        try link.mkdir(link.profile); try link.mkdir(link.store); try link.mkdir(link.temporary)
        try FileManager.default.removeItem(at: link.store)
        try FileManager.default.createSymbolicLink(at: link.store, withDestinationURL: link.temporary)
        #expect(link.state() == .init(rawValue: 2))

        let extra = try Fixture(); defer { extra.remove() }
        try extra.mkdir(extra.profile); try extra.mkdir(extra.store); try extra.mkdir(extra.temporary)
        try extra.mkdir(extra.profile.appendingPathComponent("unexpected"))
        #expect(extra.state() == .init(rawValue: 2))
    }

    @Test("creates only the exact Claude profile layout")
    func createOnly() throws {
        let fixture = try Fixture(); defer { fixture.remove() }
        #expect(fixture.prepare() == .init(rawValue: 3))
        #expect(Set(try FileManager.default.contentsOfDirectory(atPath: fixture.profile.path)) == [".claude", "tmp"])
        #expect(try FileManager.default.contentsOfDirectory(atPath: fixture.store.path).isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: fixture.temporary.path).isEmpty)
    }

    @Test("resolves the euid home text and rejects a relative home")
    func resolvesEuidHome() throws {
        let fixture = try Fixture(); defer { fixture.remove() }
        let parent = fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState/ClaudeCode")
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var resolvedHome: UnsafeMutablePointer<CChar>?
        var resolvedTemporary: UnsafeMutablePointer<CChar>?
        #expect(fixture.root.path.withCString { userHome in
            spaces_resolve_claude_code_provider_profile_at_for_testing(userHome, geteuid(), true, &resolvedHome, &resolvedTemporary)
        })
        #expect(String(cString: resolvedHome!) == parent.appendingPathComponent("default-v1").path)
        free(resolvedHome); free(resolvedTemporary)
        resolvedHome = nil; resolvedTemporary = nil
        #expect("relative".withCString { userHome in
            spaces_resolve_claude_code_provider_profile_at_for_testing(userHome, geteuid(), false, &resolvedHome, &resolvedTemporary)
        } == false)
    }

    @Test("explicit resolver creates Claude's fixed ancestors on a fresh home")
    func freshHomeCreatesAncestors() throws {
        let fixture = try Fixture(); defer { fixture.remove() }
        try fixture.createCanonicalApplicationSupport()
        var resolvedHome: UnsafeMutablePointer<CChar>?
        var resolvedTemporary: UnsafeMutablePointer<CChar>?
        #expect(fixture.root.path.withCString {
            spaces_resolve_claude_code_provider_profile_at_for_testing($0, geteuid(), true, &resolvedHome, &resolvedTemporary)
        })
        defer { free(resolvedHome); free(resolvedTemporary) }
        let root = fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState/ClaudeCode")
        #expect(FileManager.default.fileExists(atPath: root.path))
        for directory in [
            fixture.root.appendingPathComponent("Library/Application Support/Spaces"),
            fixture.root.appendingPathComponent("Library/Application Support/Spaces/ProviderState"), root
        ] {
            let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
            #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700)
        }
    }
}

private struct Fixture {
    let root: URL
    let profile: URL
    let store: URL
    let temporary: URL

    init() throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(FileManager.default.temporaryDirectory.path, &resolved) != nil else { throw POSIXError(.EIO) }
        let end = resolved.firstIndex(of: 0) ?? resolved.endIndex
        let temporaryRoot = URL(fileURLWithPath: String(decoding: resolved[..<end].map { UInt8(bitPattern: $0) }, as: UTF8.self), isDirectory: true)
        root = temporaryRoot.appendingPathComponent("spaces-claude-profile-\(UUID().uuidString)")
        profile = root.appendingPathComponent("default-v1")
        store = profile.appendingPathComponent(".claude")
        temporary = profile.appendingPathComponent("tmp")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    }

    func mkdir(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        guard chmod(url.path, 0o700) == 0 else { throw POSIXError(.EIO) }
    }

    func state() -> spaces_codex_profile_state_t {
        profile.path.withCString { spaces_claude_code_provider_profile_state($0, geteuid()) }
    }

    func prepare() -> spaces_codex_profile_state_t {
        profile.path.withCString { spaces_prepare_claude_code_provider_profile_layout($0) }
    }

    func remove() { try? FileManager.default.removeItem(at: root) }

    func createCanonicalApplicationSupport() throws {
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("Library/Application Support"),
            withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
}

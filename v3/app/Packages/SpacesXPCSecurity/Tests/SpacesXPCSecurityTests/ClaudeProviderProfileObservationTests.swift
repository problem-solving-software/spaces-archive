import Darwin
import Foundation
import Testing
import SpacesXPCSecurity

@Suite("Claude provider profile observation")
struct ClaudeProviderProfileObservationTests {
    @Test("missing prerequisite is unknown and does not create Library")
    func missingPrerequisite() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        #expect(fixture.observe().state.rawValue == 0)
        #expect(!FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent("Library").path))
    }

    @Test("missing fixed ancestors are absent and observation does not create them")
    func missingAncestors() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.mkdir(fixture.root.appendingPathComponent("Library"))
        try fixture.mkdir(fixture.applicationSupport)
        let observed = fixture.observe()
        #expect(observed.state.rawValue == 1) // ABSENT
        #expect(observed.reason.rawValue == 0) // NONE
        #expect(!FileManager.default.fileExists(atPath: fixture.spaces.path))
    }

    @Test("safe empty layout is partial, then complete layout is ready")
    func partialAndReady() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.createAncestors()
        try FileManager.default.createDirectory(at: fixture.profile, withIntermediateDirectories: false,
                                                 attributes: [.posixPermissions: 0o700])
        #expect(fixture.observe().state.rawValue == 2) // PARTIAL
        try fixture.mkdir(fixture.store)
        let marker = fixture.store.appendingPathComponent("retained-marker")
        try Data("retain".utf8).write(to: marker)
        #expect(fixture.observe().state.rawValue == 3)
        #expect(fixture.observe().reason.rawValue == 5)
        #expect(try Data(contentsOf: marker) == Data("retain".utf8))
        try fixture.mkdir(fixture.temporary)
        #expect(fixture.observe().state.rawValue == 4) // READY
    }

    @Test("unsafe existing ancestor and symlink are preserved and reported")
    func unsafeAncestors() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.createAncestors()
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fixture.spaces.path)
        let mode = fixture.observe()
        #expect(mode.state.rawValue == 3) // UNSAFE
        #expect(mode.reason.rawValue == 2) // MODE

        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fixture.spaces.path)
        try FileManager.default.removeItem(at: fixture.providerState)
        try FileManager.default.createSymbolicLink(at: fixture.providerState, withDestinationURL: fixture.spaces)
        let link = fixture.observe()
        #expect(link.state.rawValue == 3) // UNSAFE
        #expect(link.reason.rawValue == 3) // SYMLINK
    }
}

private struct Fixture {
    let root: URL
    let applicationSupport: URL
    let spaces: URL
    let providerState: URL
    let claudeRoot: URL
    let profile: URL
    let store: URL
    let temporary: URL

    init() throws {
        root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("spaces-claude-observe-\(UUID().uuidString)", isDirectory: true)
        applicationSupport = root.appendingPathComponent("Library/Application Support", isDirectory: true)
        spaces = applicationSupport.appendingPathComponent("Spaces", isDirectory: true)
        providerState = spaces.appendingPathComponent("ProviderState", isDirectory: true)
        claudeRoot = providerState.appendingPathComponent("ClaudeCode", isDirectory: true)
        profile = claudeRoot.appendingPathComponent("default-v1", isDirectory: true)
        store = profile.appendingPathComponent(".claude", isDirectory: true)
        temporary = profile.appendingPathComponent("tmp", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                 attributes: [.posixPermissions: 0o700])
    }

    func createAncestors() throws {
        try mkdir(root.appendingPathComponent("Library"))
        try mkdir(applicationSupport)
        try mkdir(spaces)
        try mkdir(providerState)
        try mkdir(claudeRoot)
    }

    func mkdir(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false,
                                                 attributes: [.posixPermissions: 0o700])
        guard chmod(url.path, 0o700) == 0 else { throw POSIXError(.EIO) }
    }

    func observe() -> spaces_codex_profile_bootstrap_projection_t {
        let canonical = root.path.withCString { realpath($0, nil) }!
        defer { free(canonical) }
        return spaces_observe_claude_code_provider_profile_at_for_testing(canonical, geteuid())
    }

    func remove() { try? FileManager.default.removeItem(at: root) }
}

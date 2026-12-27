import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

@Suite("Existing local provider account directories")
struct LocalProviderProfileTests {
    private let codex = "spaces.provider-state.codex.local-user.v1"
    private let claude = "spaces.provider-state.claude-code.local-user.v1"

    @Test("resolves both existing accounts without requiring private mode or reading contents")
    func existingAccounts() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        for (selector, directory) in [(codex, ".codex"), (claude, ".claude")] {
            let store = try fixture.directory(directory, mode: 0o755)
            let unreadable = store.appendingPathComponent("credentials")
            try Data("never read".utf8).write(to: unreadable)
            try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: unreadable.path)
            let before = try fixture.contents()
            let result = fixture.resolve(selector)
            #expect(result.status == SPACES_LOCAL_PROVIDER_PROFILE_READY)
            #expect(result.home == fixture.home.path)
            #expect(result.configuration == store.path)
            #expect(try fixture.contents() == before)
        }
    }

    @Test("missing homes and stores remain absent, unknown selectors fail closed")
    func missingAndUnknown() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_PROFILE_MISSING)
        #expect(fixture.resolve(codex, home: fixture.home.path + "/absent").status == SPACES_LOCAL_PROVIDER_PROFILE_MISSING)
        for selector in ["", "spaces.provider-state.codex.default.v1", codex + "/", "../.codex"] {
            #expect(fixture.resolve(selector).status == SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR)
        }
        #expect(try fixture.contents().isEmpty)
    }

    @Test("rejects writable homes and stores, and an unexpected owner")
    func unsafeMetadata() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let store = try fixture.directory(".codex")
        for path in [fixture.home.path, store.path] {
            for mode in [0o775, 0o757, 0o777] {
                try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path)
                #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path)
        }
        #expect(fixture.resolve(codex, owner: geteuid() == 0 ? 1 : 0).status == SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_PROFILE_READY)
    }

    @Test("rejects symlinks in the home, interior ancestors and store; rejects noncanonical paths")
    func unsafePaths() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let store = try fixture.directory(".codex")
        let link = fixture.root.appendingPathComponent("linked")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fixture.home)
        for path in [link.path, link.path + "/nested", fixture.home.path + "/.", fixture.home.path + "/../home", fixture.home.path + "//nested", "relative"] {
            #expect(fixture.resolve(codex, home: path).status == SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)
        }
        try FileManager.default.removeItem(at: store)
        try FileManager.default.createSymbolicLink(at: store, withDestinationURL: fixture.home)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)
        try FileManager.default.removeItem(at: store)
        try Data().write(to: store)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)
    }

    @Test("unreadable provider directories distinguish permission denial")
    func permissionDenied() throws {
        guard geteuid() != 0 else { return }
        let fixture = try Fixture()
        defer { fixture.remove() }
        let store = try fixture.directory(".codex", mode: 0)
        defer { _ = chmod(store.path, 0o700) }
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_PROFILE_PERMISSION_DENIED)
    }

    @Test("production selector whitelist and invalid outputs fail closed")
    func invalidArguments() {
        var home: UnsafeMutablePointer<CChar>?
        var configuration: UnsafeMutablePointer<CChar>?
        #expect(spaces_resolve_local_provider_profile("spaces.provider-state.codex.default.v1",
            &home, &configuration) == SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR)
        #expect(home == nil)
        #expect(configuration == nil)
        #expect(spaces_resolve_local_provider_profile(nil,
            &home, &configuration) == SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR)
        #expect(spaces_resolve_local_provider_profile(codex,
            nil, &configuration) == SPACES_LOCAL_PROVIDER_PROFILE_INVALID_ARGUMENT)
        #expect(configuration == nil)
    }

    @Test("production lookup uses the OS account and never returns paths on failure")
    func currentUserLookup() {
        var home: UnsafeMutablePointer<CChar>?
        var configuration: UnsafeMutablePointer<CChar>?
        let status = spaces_resolve_local_provider_profile(codex, &home, &configuration)
        defer { free(home); free(configuration) }
        if status == SPACES_LOCAL_PROVIDER_PROFILE_READY {
            let account = getpwuid(geteuid())
            #expect(account != nil)
            if let expected = account?.pointee.pw_dir, let home, let configuration {
                #expect(String(cString: home) == String(cString: expected))
                #expect(String(cString: configuration) == String(cString: expected) + "/.codex")
            } else {
                Issue.record("Ready resolution must return both paths")
            }
        } else {
            #expect(home == nil)
            #expect(configuration == nil)
        }
    }

    private struct Fixture {
        let root: URL
        let home: URL
        init() throws {
            guard let physicalTemporary = realpath(FileManager.default.temporaryDirectory.path, nil) else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            defer { free(physicalTemporary) }
            root = URL(fileURLWithPath: String(cString: physicalTemporary), isDirectory: true)
                .appendingPathComponent("LocalProviderProfile-" + UUID().uuidString)
            home = root.appendingPathComponent("home")
            try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o755])
        }
        func remove() { try? FileManager.default.removeItem(at: root) }
        func directory(_ name: String, mode: Int = 0o700) throws -> URL {
            let result = home.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: result, withIntermediateDirectories: false,
                attributes: [.posixPermissions: mode])
            return result
        }
        func contents() throws -> [String] {
            try FileManager.default.subpathsOfDirectory(atPath: home.path).sorted()
        }
        func resolve(_ selector: String, home suppliedHome: String? = nil, owner: uid_t = geteuid())
            -> (status: spaces_local_provider_profile_status_t, home: String?, configuration: String?) {
            var resolvedHome: UnsafeMutablePointer<CChar>?
            var configuration: UnsafeMutablePointer<CChar>?
            let status = spaces_resolve_local_provider_profile_at_for_testing(
                selector, suppliedHome ?? home.path, owner, &resolvedHome, &configuration)
            defer { free(resolvedHome); free(configuration) }
            if status != SPACES_LOCAL_PROVIDER_PROFILE_READY {
                #expect(resolvedHome == nil)
                #expect(configuration == nil)
            }
            return (status, resolvedHome.map { String(cString: $0) }, configuration.map { String(cString: $0) })
        }
    }
}

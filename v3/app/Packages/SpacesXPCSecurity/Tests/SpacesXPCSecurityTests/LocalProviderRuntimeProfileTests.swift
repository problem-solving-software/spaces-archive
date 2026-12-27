import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

/// The local runtime profile pairs an existing read-only local account directory with the
/// already-existing Spaces-managed temporary directory. It resolves; it never repairs.
@Suite("Local provider runtime profile resolution")
struct LocalProviderRuntimeProfileTests {
    private let codex = "spaces.provider-state.codex.local-user.v1"
    private let claude = "spaces.provider-state.claude-code.local-user.v1"

    @Test("pairs each local account with its own provider's managed temporary directory")
    func readyPairsExactPaths() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        for (selector, store, root) in [(codex, ".codex", "Codex"), (claude, ".claude", "ClaudeCode")] {
            let configuration = try fixture.localStore(store, mode: 0o755)
            let managed = try fixture.managedProfile(root)
            let before = try fixture.snapshot()
            let result = fixture.resolve(selector)
            #expect(result.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY)
            #expect(result.configuration == configuration.path)
            #expect(result.temporary == managed.appendingPathComponent("tmp").path)
            #expect(try fixture.snapshot() == before)
        }
    }

    @Test("never reads credential contents and leaves the local account untouched")
    func doesNotTouchLocalAccount() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let configuration = try fixture.localStore(".codex", mode: 0o755)
        let secret = configuration.appendingPathComponent("auth.json")
        try Data("never read".utf8).write(to: secret)
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: secret.path)
        _ = try fixture.managedProfile("Codex")
        let before = try fixture.snapshot()
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY)
        #expect(try fixture.snapshot() == before)
        // A second resolution must be equally inert: no lazily created tmp, config or home.
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY)
        #expect(try fixture.snapshot() == before)
    }

    @Test("a missing local account fails closed and creates nothing")
    func missingLocalAccount() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.managedProfile("Codex")
        let before = try fixture.snapshot()
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_MISSING)
        #expect(fixture.resolve(codex, localHome: fixture.localHome.path + "/absent").status
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_MISSING)
        #expect(try fixture.snapshot() == before)
    }

    @Test("an unsafe local account is reported, never repaired")
    func unsafeLocalAccount() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let configuration = try fixture.localStore(".codex", mode: 0o755)
        _ = try fixture.managedProfile("Codex")
        for path in [fixture.localHome.path, configuration.path] {
            for mode in [0o775, 0o757, 0o777] {
                try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path)
                #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE)
                // The rejected mode must survive: resolution does not tighten permissions.
                let observed = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
                #expect(observed == mode)
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path)
        }
        #expect(fixture.resolve(codex, owner: geteuid() == 0 ? 1 : 0).status
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY)
    }

    @Test("symlinked local homes, ancestors and stores are refused")
    func localSymlinks() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let configuration = try fixture.localStore(".codex")
        _ = try fixture.managedProfile("Codex")
        let link = fixture.root.appendingPathComponent("linked-home")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fixture.localHome)
        for path in [link.path, link.path + "/nested", fixture.localHome.path + "/.",
                     fixture.localHome.path + "/../local", fixture.localHome.path + "//nested", "relative"] {
            #expect(fixture.resolve(codex, localHome: path).status
                == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE)
        }
        try FileManager.default.removeItem(at: configuration)
        try FileManager.default.createSymbolicLink(at: configuration, withDestinationURL: fixture.localHome)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE)
    }

    @Test("an absent managed profile fails closed rather than falling back to home or /tmp")
    func missingManagedProfile() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.localStore(".codex", mode: 0o755)
        let before = try fixture.snapshot()
        let result = fixture.resolve(codex)
        #expect(result.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE)
        #expect(result.temporary == nil)
        // Nothing under the managed user home may be created by a failed resolution.
        #expect(try fixture.snapshot() == before)
        #expect(!FileManager.default.fileExists(
            atPath: fixture.managedHome.appendingPathComponent("Library/Application Support/Spaces").path))
    }

    @Test("a managed profile missing only its tmp child stays unavailable")
    func managedProfileWithoutTemporaryDirectory() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.localStore(".codex", mode: 0o755)
        let managed = try fixture.managedProfile("Codex")
        try FileManager.default.removeItem(at: managed.appendingPathComponent("tmp"))
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE)
        #expect(!FileManager.default.fileExists(atPath: managed.appendingPathComponent("tmp").path))
    }

    @Test("an unsafe or symlinked managed temporary directory is refused")
    func unsafeManagedTemporaryDirectory() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.localStore(".codex", mode: 0o755)
        let managed = try fixture.managedProfile("Codex")
        let temporary = managed.appendingPathComponent("tmp")
        for mode in [0o755, 0o770, 0o777] {
            try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: temporary.path)
            #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE)
        }
        try FileManager.default.removeItem(at: temporary)
        try FileManager.default.createSymbolicLink(at: temporary, withDestinationURL: fixture.localHome)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE)
    }

    @Test("each selector binds only its own provider's managed root")
    func crossProviderBindingRefused() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.localStore(".codex", mode: 0o755)
        _ = try fixture.localStore(".claude", mode: 0o755)
        let claudeManaged = try fixture.managedProfile("ClaudeCode")
        // Only ClaudeCode managed state exists: the Codex selector must not borrow it.
        let borrowed = fixture.resolve(codex)
        #expect(borrowed.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE)
        #expect(borrowed.temporary == nil)
        let bound = fixture.resolve(claude)
        #expect(bound.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY)
        #expect(bound.temporary == claudeManaged.appendingPathComponent("tmp").path)
        #expect(bound.configuration == fixture.localHome.appendingPathComponent(".claude").path)
    }

    @Test("only the two local-user selectors are accepted")
    func closedSelectorSet() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.localStore(".codex", mode: 0o755)
        _ = try fixture.managedProfile("Codex")
        for selector in ["", "spaces.provider-state.codex.default.v1",
                         "spaces.provider-state.claude-code.default.v1",
                         codex + "/", codex.uppercased(), " " + codex, "../.codex"] {
            #expect(fixture.resolve(selector).status
                == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR)
        }
    }

    @Test("production entry point refuses unknown selectors and invalid outputs without paths")
    func productionArgumentGuards() {
        var configuration: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        #expect(spaces_resolve_local_provider_runtime_profile(
            "spaces.provider-state.codex.default.v1", &configuration, &temporary)
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR)
        #expect(configuration == nil)
        #expect(temporary == nil)
        #expect(spaces_resolve_local_provider_runtime_profile(nil, &configuration, &temporary)
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR)
        #expect(spaces_resolve_local_provider_runtime_profile(codex, nil, &temporary)
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT)
        #expect(temporary == nil)
        #expect(spaces_resolve_local_provider_runtime_profile(codex, &configuration, nil)
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT)
        #expect(configuration == nil)
    }

    @Test("production resolution either yields both real paths or neither")
    func productionResolutionIsTotal() {
        var configuration: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        let status = spaces_resolve_local_provider_runtime_profile(codex, &configuration, &temporary)
        defer { free(configuration); free(temporary) }
        guard status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY else {
            #expect(configuration == nil)
            #expect(temporary == nil)
            return
        }
        guard let configuration, let temporary, let account = getpwuid(geteuid()),
              let home = account.pointee.pw_dir else {
            Issue.record("Ready resolution must return both paths for a known account")
            return
        }
        let userHome = String(cString: home)
        #expect(String(cString: configuration) == userHome + "/.codex")
        #expect(String(cString: temporary)
            == userHome + "/Library/Application Support/Spaces/ProviderState/Codex/default-v1/tmp")
    }

    private struct Fixture {
        let root: URL
        let localHome: URL
        let managedHome: URL

        init() throws {
            guard let physical = realpath(FileManager.default.temporaryDirectory.path, nil) else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            defer { free(physical) }
            root = URL(fileURLWithPath: String(cString: physical), isDirectory: true)
                .appendingPathComponent("LocalProviderRuntimeProfile-" + UUID().uuidString)
            localHome = root.appendingPathComponent("local")
            managedHome = root.appendingPathComponent("managed")
            for directory in [localHome, managedHome] {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o755])
            }
        }

        func remove() { try? FileManager.default.removeItem(at: root) }

        func localStore(_ name: String, mode: Int = 0o700) throws -> URL {
            let result = localHome.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: result, withIntermediateDirectories: false,
                attributes: [.posixPermissions: mode])
            return result
        }

        /// Builds the exact managed layout the production resolver expects, so the seam under
        /// test observes real Spaces-owned state rather than an arbitrary caller path.
        @discardableResult
        func managedProfile(_ rootName: String) throws -> URL {
            var directory = managedHome
            for (component, mode) in [("Library", 0o755), ("Application Support", 0o755),
                                      ("Spaces", 0o700), ("ProviderState", 0o700),
                                      (rootName, 0o700), ("default-v1", 0o700)] {
                directory = directory.appendingPathComponent(component)
                if !FileManager.default.fileExists(atPath: directory.path) {
                    try FileManager.default.createDirectory(at: directory,
                        withIntermediateDirectories: false, attributes: [.posixPermissions: mode])
                }
            }
            let store = rootName == "Codex" ? ".codex" : ".claude"
            for child in [store, "tmp"] {
                try FileManager.default.createDirectory(at: directory.appendingPathComponent(child),
                    withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            }
            return directory
        }

        func snapshot() throws -> [String] {
            try [localHome, managedHome].flatMap { base in
                try FileManager.default.subpathsOfDirectory(atPath: base.path)
                    .map { base.lastPathComponent + "/" + $0 }
            }.sorted()
        }

        func resolve(_ selector: String, localHome suppliedLocalHome: String? = nil,
                     managedHome suppliedManagedHome: String? = nil, owner: uid_t = geteuid())
            -> (status: spaces_local_provider_runtime_profile_status_t,
                configuration: String?, temporary: String?) {
            var configuration: UnsafeMutablePointer<CChar>?
            var temporary: UnsafeMutablePointer<CChar>?
            let status = spaces_resolve_local_provider_runtime_profile_at_for_testing(
                selector, suppliedLocalHome ?? localHome.path,
                suppliedManagedHome ?? managedHome.path, owner, &configuration, &temporary)
            defer { free(configuration); free(temporary) }
            if status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY {
                #expect(configuration == nil)
                #expect(temporary == nil)
            }
            return (status, configuration.map { String(cString: $0) },
                    temporary.map { String(cString: $0) })
        }
    }
}

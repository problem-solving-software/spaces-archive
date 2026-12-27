import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

/// The local account-probe environment needs the effective user's home *and* short name, which
/// the existing runtime-profile resolver deliberately discarded. This detail entry point adds
/// exactly those two values under the same read-only rules; it opens no new path, creates
/// nothing, and reads no credential contents. The existing three-output resolver keeps its
/// current signature, statuses and paths.
@Suite("Local provider account detail resolution")
struct LocalProviderAccountDetailTests {
    private let codex = "spaces.provider-state.codex.local-user.v1"
    private let claude = "spaces.provider-state.claude-code.local-user.v1"

    @Test("returns the account home and short name alongside the existing configuration and tmp")
    func readyReturnsAccountDetail() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let configuration = try fixture.localStore(".claude", mode: 0o755)
        let managed = try fixture.managedProfile("ClaudeCode")
        let before = try fixture.snapshot()
        let result = fixture.resolve(claude)
        #expect(result.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY)
        #expect(result.configuration == configuration.path)
        #expect(result.temporary == managed.appendingPathComponent("tmp").path)
        #expect(result.userHome == fixture.localHome.path)
        // The name is the effective uid's record name, not a component of the injected path.
        #expect(result.userName == Self.effectiveAccountName())
        #expect(try fixture.snapshot() == before)
    }

    @Test("the detail resolution agrees exactly with the existing three-output resolver")
    func agreesWithExistingResolver() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        for (selector, store, root) in [(codex, ".codex", "Codex"), (claude, ".claude", "ClaudeCode")] {
            _ = try fixture.localStore(store, mode: 0o755)
            _ = try fixture.managedProfile(root)
            let existing = fixture.resolveExisting(selector)
            let detail = fixture.resolve(selector)
            #expect(detail.status == existing.status)
            #expect(detail.configuration == existing.configuration)
            #expect(detail.temporary == existing.temporary)
        }
    }

    @Test("every non-ready status yields no account detail at all")
    func failuresYieldNoDetail() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        // Missing local account.
        _ = try fixture.managedProfile("Codex")
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_MISSING)
        // Present but unsafe local account.
        let configuration = try fixture.localStore(".codex", mode: 0o777)
        #expect(fixture.resolve(codex).status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: configuration.path)
        // Absent managed temporary state must not fall back to the user home or /tmp.
        let temporary = try fixture.managedProfile("Codex").appendingPathComponent("tmp")
        try FileManager.default.removeItem(at: temporary)
        let unavailable = fixture.resolve(codex)
        #expect(unavailable.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE)
        #expect(unavailable.userHome == nil)
        #expect(unavailable.userName == nil)
        #expect(!FileManager.default.fileExists(atPath: temporary.path))
    }

    @Test("only the two local-user selectors reach the detail resolver")
    func closedSelectorSet() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        _ = try fixture.localStore(".claude", mode: 0o755)
        _ = try fixture.managedProfile("ClaudeCode")
        for selector in ["", "spaces.provider-state.claude-code.default.v1",
                         "spaces.provider-state.codex.default.v1", claude + "/", claude.uppercased(),
                         " " + claude, "../.claude", "/Users/example/.claude"] {
            let result = fixture.resolve(selector)
            #expect(result.status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR)
            #expect(result.userHome == nil)
            #expect(result.userName == nil)
        }
    }

    @Test("production entry point refuses unknown selectors and aliased or missing outputs")
    func productionArgumentGuards() {
        var configuration: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        var userHome: UnsafeMutablePointer<CChar>?
        var userName: UnsafeMutablePointer<CChar>?
        #expect(spaces_resolve_local_provider_account_detail(
            "spaces.provider-state.claude-code.default.v1",
            &configuration, &temporary, &userHome, &userName)
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR)
        #expect(configuration == nil && temporary == nil && userHome == nil && userName == nil)
        #expect(spaces_resolve_local_provider_account_detail(nil, &configuration, &temporary, &userHome, &userName)
            == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR)
        let missingOutputStatuses = [
            spaces_resolve_local_provider_account_detail(claude, nil, &temporary, &userHome, &userName),
            spaces_resolve_local_provider_account_detail(claude, &configuration, nil, &userHome, &userName),
            spaces_resolve_local_provider_account_detail(claude, &configuration, &temporary, nil, &userName),
            spaces_resolve_local_provider_account_detail(claude, &configuration, &temporary, &userHome, nil),
        ]
        for status in missingOutputStatuses {
            #expect(status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT)
        }
        // Aliased outputs would let one write clobber another and leak an unfreed string, so the
        // resolver refuses them. Swift may materialize distinct temporaries for repeated `&`
        // arguments, so the aliasing rule is exercised through explicit identical addresses.
        withUnsafeMutablePointer(to: &configuration) { slot in
            #expect(spaces_resolve_local_provider_account_detail(claude, slot, slot, &userHome, &userName)
                == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT)
            #expect(spaces_resolve_local_provider_account_detail(claude, slot, &temporary, &userHome, slot)
                == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT)
        }
    }

    @Test("production resolution yields either every value or none, derived from the effective uid")
    func productionResolutionIsTotal() {
        var configuration: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        var userHome: UnsafeMutablePointer<CChar>?
        var userName: UnsafeMutablePointer<CChar>?
        let status = spaces_resolve_local_provider_account_detail(
            claude, &configuration, &temporary, &userHome, &userName)
        defer { free(configuration); free(temporary); free(userHome); free(userName) }
        guard status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY else {
            #expect(configuration == nil && temporary == nil && userHome == nil && userName == nil)
            return
        }
        guard let configuration, let temporary, let userHome, let userName,
              let account = getpwuid(geteuid()), let home = account.pointee.pw_dir,
              let name = account.pointee.pw_name else {
            Issue.record("Ready resolution must return every value for a known account")
            return
        }
        let resolvedHome = String(cString: home)
        #expect(String(cString: userHome) == resolvedHome)
        #expect(String(cString: userName) == String(cString: name))
        #expect(String(cString: configuration) == resolvedHome + "/.claude")
        #expect(String(cString: temporary)
            == resolvedHome + "/Library/Application Support/Spaces/ProviderState/ClaudeCode/default-v1/tmp")
        // The Spaces-owned temporary directory never sits inside the local provider account.
        #expect(!String(cString: temporary).hasPrefix(resolvedHome + "/.claude"))
    }

    private static func effectiveAccountName() -> String? {
        guard let account = getpwuid(geteuid()), let name = account.pointee.pw_name else { return nil }
        return String(cString: name)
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
                .appendingPathComponent("LocalProviderAccountDetail-" + UUID().uuidString)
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
            if !FileManager.default.fileExists(atPath: result.path) {
                try FileManager.default.createDirectory(at: result, withIntermediateDirectories: false,
                    attributes: [.posixPermissions: mode])
            }
            return result
        }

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
                let path = directory.appendingPathComponent(child)
                if !FileManager.default.fileExists(atPath: path.path) {
                    try FileManager.default.createDirectory(at: path,
                        withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                }
            }
            return directory
        }

        func snapshot() throws -> [String] {
            try [localHome, managedHome].flatMap { base in
                try FileManager.default.subpathsOfDirectory(atPath: base.path)
                    .map { base.lastPathComponent + "/" + $0 }
            }.sorted()
        }

        func resolve(_ selector: String, owner: uid_t = geteuid())
            -> (status: spaces_local_provider_runtime_profile_status_t, configuration: String?,
                temporary: String?, userHome: String?, userName: String?) {
            var configuration: UnsafeMutablePointer<CChar>?
            var temporary: UnsafeMutablePointer<CChar>?
            var home: UnsafeMutablePointer<CChar>?
            var name: UnsafeMutablePointer<CChar>?
            let status = spaces_resolve_local_provider_account_detail_at_for_testing(
                selector, localHome.path, managedHome.path, owner,
                &configuration, &temporary, &home, &name)
            defer { free(configuration); free(temporary); free(home); free(name) }
            if status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY {
                #expect(configuration == nil && temporary == nil && home == nil && name == nil)
            }
            return (status, configuration.map { String(cString: $0) },
                    temporary.map { String(cString: $0) }, home.map { String(cString: $0) },
                    name.map { String(cString: $0) })
        }

        func resolveExisting(_ selector: String, owner: uid_t = geteuid())
            -> (status: spaces_local_provider_runtime_profile_status_t,
                configuration: String?, temporary: String?) {
            var configuration: UnsafeMutablePointer<CChar>?
            var temporary: UnsafeMutablePointer<CChar>?
            let status = spaces_resolve_local_provider_runtime_profile_at_for_testing(
                selector, localHome.path, managedHome.path, owner, &configuration, &temporary)
            defer { free(configuration); free(temporary) }
            return (status, configuration.map { String(cString: $0) },
                    temporary.map { String(cString: $0) })
        }
    }
}

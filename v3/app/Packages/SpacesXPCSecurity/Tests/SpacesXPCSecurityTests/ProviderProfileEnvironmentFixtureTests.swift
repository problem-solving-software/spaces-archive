import XCTest
import SpacesXPCSecurity

final class ProviderProfileEnvironmentFixtureTests: XCTestCase {
    private func providerEnvironment(selector: String, home: String, cleanup: Bool) -> [String] {
        var state: UnsafeMutablePointer<CChar>?
        var providerHome: UnsafeMutablePointer<CChar>?
        var temporary: UnsafeMutablePointer<CChar>?
        let result = selector.withCString { selectorPointer in
            home.withCString { homePointer in
                let temporaryPath = "\(home)/tmp"
                return temporaryPath.withCString { temporaryPointer in
                    spaces_provider_profile_environment_build_for_testing(
                        selectorPointer, homePointer, temporaryPointer, cleanup,
                        &state, &providerHome, &temporary)
                }
            }
        }
        XCTAssertTrue(result)
        defer { free(state); free(providerHome); free(temporary) }
        return [String(cString: state!), String(cString: providerHome!), String(cString: temporary!)]
    }

    func testCodexSpawnFixtureMatchesThe02311d5Array() {
        XCTAssertEqual(providerEnvironment(selector: "spaces.provider-state.codex.default.v1", home: "/fixture/ProviderState/Codex/default-v1", cleanup: false), [
            "SPACES_CODEX_PROVIDER_STATE_REF=spaces.provider-state.codex.default.v1",
            "SPACES_CODEX_PROVIDER_HOME=/fixture/ProviderState/Codex/default-v1",
            "SPACES_CODEX_PROVIDER_TMPDIR=/fixture/ProviderState/Codex/default-v1/tmp",
        ])
        XCTAssertEqual(providerEnvironment(selector: "spaces.provider-state.codex.default.v1", home: "/fixture/ProviderState/Codex/default-v1", cleanup: true), [
            "SPACES_CODEX_PROVIDER_STATE_REF=spaces.provider-state.codex.default.v1",
            "SPACES_CODEX_PROVIDER_HOME=/fixture/ProviderState/Codex/default-v1",
            "TMPDIR=/fixture/ProviderState/Codex/default-v1/tmp",
        ])
    }

    func testClaudeSpawnAndCleanupFixturesHaveExactKeysAndValues() {
        XCTAssertEqual(providerEnvironment(selector: "spaces.provider-state.claude-code.default.v1", home: "/fixture/ProviderState/ClaudeCode/default-v1", cleanup: false), [
            "SPACES_CLAUDE_CODE_PROVIDER_STATE_REF=spaces.provider-state.claude-code.default.v1",
            "SPACES_CLAUDE_CODE_PROVIDER_HOME=/fixture/ProviderState/ClaudeCode/default-v1",
            "SPACES_CLAUDE_CODE_PROVIDER_TMPDIR=/fixture/ProviderState/ClaudeCode/default-v1/tmp",
        ])
        XCTAssertEqual(providerEnvironment(selector: "spaces.provider-state.claude-code.default.v1", home: "/fixture/ProviderState/ClaudeCode/default-v1", cleanup: true), [
            "SPACES_CLAUDE_CODE_PROVIDER_STATE_REF=spaces.provider-state.claude-code.default.v1",
            "SPACES_CLAUDE_CODE_PROVIDER_HOME=/fixture/ProviderState/ClaudeCode/default-v1",
            "TMPDIR=/fixture/ProviderState/ClaudeCode/default-v1/tmp",
        ])
        XCTAssertFalse(providerEnvironment(selector: "spaces.provider-state.claude-code.default.v1", home: "/fixture/ProviderState/ClaudeCode/default-v1", cleanup: false).contains { $0.hasPrefix("SPACES_CLAUDE_CODE_EXECUTABLE=") })
        XCTAssertFalse(providerEnvironment(selector: "spaces.provider-state.claude-code.default.v1", home: "/fixture/ProviderState/ClaudeCode/default-v1", cleanup: true).contains { $0.hasPrefix("SPACES_CLAUDE_CODE_EXECUTABLE=") })
    }

    /// The local-user account source uses the same Claude environment names and the same
    /// Spaces-owned paths; only the selector value differs, so the Worker learns which account the
    /// probe lane was asked for without gaining any new path.
    func testLocalUserAccountSourceChangesOnlyTheSelectorValue() {
        let home = "/fixture/ProviderState/ClaudeCode/default-v1"
        XCTAssertEqual(
            providerEnvironment(selector: "spaces.provider-state.claude-code.local-user.v1",
                                home: home, cleanup: false),
            [
                "SPACES_CLAUDE_CODE_PROVIDER_STATE_REF=spaces.provider-state.claude-code.local-user.v1",
                "SPACES_CLAUDE_CODE_PROVIDER_HOME=\(home)",
                "SPACES_CLAUDE_CODE_PROVIDER_TMPDIR=\(home)/tmp",
            ])
    }

    func testCodexLocalUserSourceUsesCodexWorkerKeys() {
        let home = "/fixture/local-home"
        XCTAssertEqual(
            providerEnvironment(selector: "spaces.provider-state.codex.local-user.v1",
                                home: home, cleanup: false),
            [
                "SPACES_CODEX_PROVIDER_STATE_REF=spaces.provider-state.codex.local-user.v1",
                "SPACES_CODEX_PROVIDER_HOME=\(home)",
                "SPACES_CODEX_PROVIDER_TMPDIR=\(home)/tmp",
            ])
    }

    /// Selector admission stays closed: no third provider or near miss builds an environment.
    func testUnknownSelectorsBuildNoEnvironment() {
        for selector in ["spaces.provider-state.claude-code.local-user.v2",
                         "spaces.provider-state.other.default.v1", ""] {
            var state: UnsafeMutablePointer<CChar>?
            var providerHome: UnsafeMutablePointer<CChar>?
            var temporary: UnsafeMutablePointer<CChar>?
            let built = selector.withCString { selectorPointer in
                "/fixture/home".withCString { homePointer in
                    "/fixture/home/tmp".withCString { temporaryPointer in
                        spaces_provider_profile_environment_build_for_testing(
                            selectorPointer, homePointer, temporaryPointer, false,
                            &state, &providerHome, &temporary)
                    }
                }
            }
            XCTAssertFalse(built, selector)
            XCTAssertNil(state)
            XCTAssertNil(providerHome)
            XCTAssertNil(temporary)
        }
    }
}

import Darwin
import SpacesXPCSecurity
import Testing

@Suite("Codex installed-image policy")
struct CodexInstalledImagePolicyTests {
    @Test("the exact Applications owner/gid/mode exception is closed")
    func applicationsAncestorException() {
        #expect(spaces_codex_installation_ancestor_policy_for_testing(0, 80, 0o755, true))
        #expect(spaces_codex_installation_ancestor_policy_for_testing(0, 80, 0o775, true))

        let mutations: [(uid_t, gid_t, UInt32)] = [
            (1, 80, 0o755),
            (0, 81, 0o755),
            (0, 80, 0o754),
            (0, 80, 0o777),
            (0, 80, 0o4755),
        ]
        for (owner, group, mode) in mutations {
            #expect(!spaces_codex_installation_ancestor_policy_for_testing(
                owner, group, mode, true
            ))
        }
    }
}

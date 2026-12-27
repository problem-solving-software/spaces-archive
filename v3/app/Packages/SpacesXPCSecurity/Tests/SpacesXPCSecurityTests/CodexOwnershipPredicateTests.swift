import Darwin
import SpacesXPCSecurity
import Testing

#if DEBUG
@Suite("Codex installed-image ownership predicate")
struct CodexOwnershipPredicateTests {
    @Test("retains the root owner branch")
    func retainsRootBranch() {
        #expect(spaces_codex_installation_ancestor_policy_for_testing(
            0, 0, 0o755, false
        ))
        #expect(!spaces_codex_installation_ancestor_policy_for_testing(
            1, 0, 0o755, false
        ))
    }

    @Test("accepts only the fixed non-root owner chain")
    func acceptsExactNonRootChain() {
        #expect(spaces_codex_non_root_ownership_policy_for_testing(
            502, 501, 80, 0o755, false
        ))
        #expect(spaces_codex_non_root_ownership_policy_for_testing(
            502, 0, 0, 0o755, false
        ) == false)
    }

    @Test("rejects non-root owner, group, mode, and euid drift")
    func rejectsNonRootDrift() {
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            501, 501, 80, 0o755, false
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 500, 80, 0o755, false
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 501, 81, 0o755, false
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 501, 80, 0o775, false
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 501, 80, 0o4755, false
        ))
    }

    @Test("keeps the exact Applications exception separate")
    func applicationsException() {
        #expect(spaces_codex_non_root_ownership_policy_for_testing(
            502, 0, 80, 0o755, true
        ))
        #expect(spaces_codex_non_root_ownership_policy_for_testing(
            502, 0, 80, 0o775, true
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 0, 80, 0o777, true
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 0, 80, 0o4755, true
        ))
        #expect(!spaces_codex_non_root_ownership_policy_for_testing(
            502, 501, 80, 0o755, true
        ))
    }
}
#endif

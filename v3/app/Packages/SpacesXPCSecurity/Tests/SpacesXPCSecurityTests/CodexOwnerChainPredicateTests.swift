import SpacesXPCSecurity
import Testing

private func ownerChainIsSafe(_ components: [spaces_codex_owner_chain_component_t]) -> Bool {
    components.withUnsafeBufferPointer { buffer in
        spaces_codex_owner_chain_is_safe_for_testing(502, buffer.baseAddress, buffer.count)
    }
}

@Suite("Codex owner-chain predicate")
struct CodexOwnerChainPredicateTests {
    @Test("accepts root and exact non-root chains")
    func acceptsApprovedChains() {
        let root = [
            spaces_codex_owner_chain_component_t(owner: 0, group: 80, mode: 0o755, applications_exception: true, bundle: false),
            spaces_codex_owner_chain_component_t(owner: 0, group: 42, mode: 0o755, applications_exception: false, bundle: true),
            spaces_codex_owner_chain_component_t(owner: 0, group: 42, mode: 0o755, applications_exception: false, bundle: false),
        ]
        let nonRoot = [
            spaces_codex_owner_chain_component_t(owner: 0, group: 80, mode: 0o755, applications_exception: true, bundle: false),
            spaces_codex_owner_chain_component_t(owner: 501, group: 80, mode: 0o755, applications_exception: false, bundle: true),
            spaces_codex_owner_chain_component_t(owner: 501, group: 80, mode: 0o755, applications_exception: false, bundle: false),
        ]
        #expect(ownerChainIsSafe(root))
        #expect(ownerChainIsSafe(nonRoot))
    }

    @Test("rejects owner, gid, mode, and continuity mutations")
    func rejectsMutations() {
        let base = [
            spaces_codex_owner_chain_component_t(owner: 0, group: 80, mode: 0o755, applications_exception: true, bundle: false),
            spaces_codex_owner_chain_component_t(owner: 501, group: 80, mode: 0o755, applications_exception: false, bundle: true),
            spaces_codex_owner_chain_component_t(owner: 501, group: 80, mode: 0o755, applications_exception: false, bundle: false),
        ]
        let rootContinuity = [
            spaces_codex_owner_chain_component_t(owner: 0, group: 80, mode: 0o755, applications_exception: true, bundle: false),
            spaces_codex_owner_chain_component_t(owner: 0, group: 42, mode: 0o755, applications_exception: false, bundle: true),
            spaces_codex_owner_chain_component_t(owner: 0, group: 43, mode: 0o755, applications_exception: false, bundle: false),
        ]
        let mutations = [
            [base[0], spaces_codex_owner_chain_component_t(owner: 502, group: 80, mode: 0o755, applications_exception: false, bundle: true), base[2]],
            [base[0], base[1], spaces_codex_owner_chain_component_t(owner: 501, group: 81, mode: 0o755, applications_exception: false, bundle: false)],
            [base[0], base[1], spaces_codex_owner_chain_component_t(owner: 501, group: 80, mode: 0o775, applications_exception: false, bundle: false)],
        ]
        for mutation in mutations { #expect(!ownerChainIsSafe(mutation)) }
        #expect(!ownerChainIsSafe(rootContinuity))
    }
}

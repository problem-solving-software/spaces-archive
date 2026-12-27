import Testing

@_silgen_name("spaces_worker_provider_cleanup_selection_for_testing")
private func providerCleanupSelection(_ selector: UnsafePointer<CChar>) -> Int32

@Suite("Provider cleanup selector binding")
struct ProviderCleanupSelectorTests {
    @Test("managed and local Codex cleanup select their exact persistent descriptors")
    func exactSelection() {
        #expect(providerCleanupSelection("spaces.provider-state.codex.default.v1") == 1)
        #expect(providerCleanupSelection("spaces.provider-state.codex.local-user.v1") == 2)
    }

    @Test("unknown cleanup selector is refused")
    func unknownSelection() {
        for selector in ["", "spaces.provider-state.codex.other.v1",
                         "spaces.provider-state.claude-code.local-user.v1"] {
            #expect(providerCleanupSelection(selector) == 0)
        }
    }
}

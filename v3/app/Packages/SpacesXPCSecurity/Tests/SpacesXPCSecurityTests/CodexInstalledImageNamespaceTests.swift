import Foundation
import SpacesXPCSecurity
import Testing

private let installedNamespaceLeaf = "/Applications/ChatGPT.app/Contents/Resources/codex"

@Suite("Codex installed-image namespace")
struct CodexInstalledImageNamespaceTests {
    @Test(
        "accepts the fixed namespace through the production owner-chain seam",
        .enabled(if: FileManager.default.fileExists(atPath: installedNamespaceLeaf))
    )
    func acceptsFixedNamespace() {
        #expect(spaces_codex_fixed_namespace_is_safe_for_testing())
    }
}

import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

private final class ClaudeAncestorSwapContext {
    let selectedAncestor: String
    let retainedAncestor: String
    let replacementAncestor: String
    var swapped = false

    init(selectedAncestor: String, retainedAncestor: String, replacementAncestor: String) {
        self.selectedAncestor = selectedAncestor
        self.retainedAncestor = retainedAncestor
        self.replacementAncestor = replacementAncestor
    }
}

private func swapClaudeAncestor(_ rawContext: UnsafeMutableRawPointer?) {
    guard let rawContext else { return }
    let context = Unmanaged<ClaudeAncestorSwapContext>.fromOpaque(rawContext).takeUnretainedValue()
    context.swapped = rename(context.selectedAncestor, context.retainedAncestor) == 0
        && symlink(context.replacementAncestor, context.selectedAncestor) == 0
}

@Suite("Claude installed-image policy")
struct ClaudeInstalledImagePolicyTests {
    @Test("the gid-80 ancestor exception is closed")
    func ancestorMatrix() {
        #expect(spaces_claude_installation_ancestor_policy_for_testing(502, 80, 0o775, 502, true))
        #expect(!spaces_claude_installation_ancestor_policy_for_testing(0, 80, 0o775, 502, true))
        #expect(!spaces_claude_installation_ancestor_policy_for_testing(502, 81, 0o775, 502, true))
        #expect(!spaces_claude_installation_ancestor_policy_for_testing(502, 80, 0o775, 502, false))
        #expect(!spaces_claude_installation_ancestor_policy_for_testing(502, 80, 0o777, 502, true))
        #expect(!spaces_claude_installation_ancestor_policy_for_testing(502, 80, 0o2775, 502, true))
    }

    @Test("the leaf predicate requires a single executable regular file")
    func leafMatrix() {
        #expect(spaces_claude_installation_leaf_policy_for_testing(502, 80, 0o755, 1, true, true))
        #expect(!spaces_claude_installation_leaf_policy_for_testing(502, 80, 0o755, 2, true, true))
        #expect(!spaces_claude_installation_leaf_policy_for_testing(502, 80, 0o775, 1, true, true))
        #expect(!spaces_claude_installation_leaf_policy_for_testing(502, 80, 0o755, 1, false, true))
        #expect(!spaces_claude_installation_leaf_policy_for_testing(501, 80, 0o755, 1, true, true))
    }

    @Test("an ancestor swap cannot redirect the retained leaf")
    func ancestorSwapRejects() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("spaces-claude-image-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let selectedAncestor = root.appendingPathComponent("opt/homebrew/Caskroom")
        let selectedLeaf = selectedAncestor
            .appendingPathComponent("claude-code/2.1.236/claude")
        let replacementAncestor = root.appendingPathComponent("replacement")
        let replacementLeaf = replacementAncestor
            .appendingPathComponent("claude-code/2.1.236/claude")
        try FileManager.default.createDirectory(
            at: selectedLeaf.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(
            at: replacementLeaf.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("fixture".utf8).write(to: selectedLeaf)
        try FileManager.default.copyItem(at: selectedLeaf, to: replacementLeaf)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: selectedLeaf.path)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: replacementLeaf.path)

        #expect(spaces_claude_installed_namespace_for_testing(root.path, nil, nil))

        let context = ClaudeAncestorSwapContext(
            selectedAncestor: selectedAncestor.path,
            retainedAncestor: root.appendingPathComponent("retained-caskroom").path,
            replacementAncestor: replacementAncestor.path)
        let opaque = Unmanaged.passUnretained(context).toOpaque()
        let redirected = spaces_claude_installed_namespace_for_testing(
            root.path, swapClaudeAncestor, opaque)
        #expect(!redirected)
        #expect(context.swapped)
    }

    @Test("a matching truncated CDHash cannot substitute for the pinned full digest")
    func fullCDHashMustMatch() {
        let truncated: [UInt8] = [
            0x7e, 0x19, 0x6c, 0x96, 0x2f, 0xe4, 0xfb, 0x0c, 0xd7, 0x0b,
            0x2d, 0xff, 0x52, 0x7a, 0x64, 0xad, 0x61, 0x4c, 0xe0, 0x05,
        ]
        let pinnedFull: [UInt8] = truncated + [
            0x89, 0x2f, 0x9e, 0x95, 0x4b, 0x61, 0x0d, 0x76, 0xf3, 0xef, 0x25, 0x8d,
        ]
        var driftedFull = pinnedFull
        driftedFull[31] ^= 0xff

        let accepted = truncated.withUnsafeBufferPointer { shortBytes in
            pinnedFull.withUnsafeBufferPointer { fullBytes in
                spaces_claude_signing_hashes_match_for_testing(
                    shortBytes.baseAddress, shortBytes.count, fullBytes.baseAddress, fullBytes.count)
            }
        }
        let driftAccepted = truncated.withUnsafeBufferPointer { shortBytes in
            driftedFull.withUnsafeBufferPointer { fullBytes in
                spaces_claude_signing_hashes_match_for_testing(
                    shortBytes.baseAddress, shortBytes.count, fullBytes.baseAddress, fullBytes.count)
            }
        }
        #expect(accepted)
        #expect(!driftAccepted)
    }

    @Test(
        "the installed pinned image retains its reviewed CDHash",
        .enabled(
            if: FileManager.default.fileExists(
                atPath: "/opt/homebrew/Caskroom/claude-code/2.1.236/claude"),
            "pinned Claude Code 2.1.236 image is absent"))
    func installedImageMatchesPinnedCDHash() {
        var report = spaces_codex_executable_report_t()
        #expect(spaces_claude_code_installed_image_validate(&report))
        let observed = withUnsafeBytes(of: report.cdhash) {
            Array($0.prefix(Int(report.cdhash_length)))
        }
        #expect(observed == [
            0x7e, 0x19, 0x6c, 0x96, 0x2f, 0xe4, 0xfb, 0x0c, 0xd7, 0x0b,
            0x2d, 0xff, 0x52, 0x7a, 0x64, 0xad, 0x61, 0x4c, 0xe0, 0x05,
        ])
    }
}

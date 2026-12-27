import Foundation
import Testing
import SpacesXPCSecurity

#if DEBUG
private let installedCodexPath = "/Applications/ChatGPT.app/Contents/Resources/codex"
private let installedCodexIsPresent = FileManager.default.fileExists(atPath: installedCodexPath)

@Suite("Codex preflight incompatibility mapping", .serialized)
struct CodexPreflightIncompatibilityTests {
    @Test(
        "known compatibility exits with empty output are ordinary unavailable",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func knownMismatchIsUnavailable() throws {
        for exitCode in [178, 179, 180] {
            let fixture = try RuntimeFixture("exit \(exitCode)\n")
            var evidence = spaces_codex_preflight_evidence_t()

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                // This checks exit classification, not latency. Two native signature
                // evaluations can exceed two seconds under a concurrent package run.
                fixture.path, &evidence, 10_000, nil
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_UNAVAILABLE)
            #expect(evidence.version.0 == 0)
            #expect(evidence.report.inode == 0)
        }
    }

    @Test(
        "unknown or partial output remains a failure even with a known exit",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func malformedMismatchIsFailure() throws {
        for script in ["exit 0\n", "exit 141\n", "printf '\\x00' >&1; exit 178\n"] {
            let fixture = try RuntimeFixture(script)
            var evidence = spaces_codex_preflight_evidence_t()

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, 2_000, nil
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
            #expect(evidence.version.0 == 0)
            #expect(evidence.report.inode == 0)
        }
    }

    @Test("known rejection still checks the deadline after its second report",
          .enabled(if: installedCodexIsPresent, "requires an installed Codex"))
    func lateMismatchIsFailure() throws {
        let fixture = try RuntimeFixture("exit 178\n")
        var evidence = spaces_codex_preflight_evidence_t()
        spaces_codex_stall_next_preflight_after_report_for_testing(900)
        defer { spaces_codex_stall_next_preflight_after_report_for_testing(0) }
        let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
            fixture.path, &evidence, 500, nil
        )
        #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
        #expect(evidence.report.inode == 0)
    }
}

private struct RuntimeFixture: ~Copyable {
    let path: String
    private let directory: URL

    init(_ script: String) throws {
        directory = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("spaces-preflight-incompatibility-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        let executable = directory.appendingPathComponent("runtime")
        try ("#!/bin/bash\n" + script).write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
        path = executable.path
    }

    deinit { try? FileManager.default.removeItem(at: directory) }
}
#endif

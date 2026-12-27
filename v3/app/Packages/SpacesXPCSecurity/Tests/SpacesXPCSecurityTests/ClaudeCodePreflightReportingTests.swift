import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

#if DEBUG
private func rejectingClaudeReport(
    _ report: UnsafeMutablePointer<spaces_codex_executable_report_t>?
) -> Bool {
    guard let report else { return false }
    report.pointee.hardened_runtime = false
    report.pointee.cdhash_length = Int(SPACES_CODEX_REPORT_CDHASH_LENGTH)
    withUnsafeMutableBytes(of: &report.pointee.identifier) { bytes in
        bytes.initializeMemory(as: UInt8.self, repeating: 0)
        bytes.copyBytes(from: "com.apple.sh".utf8)
    }
    _ = withUnsafeMutableBytes(of: &report.pointee.cdhash) { bytes in
        bytes.initializeMemory(as: UInt8.self, repeating: 0xa5)
    }
    return true
}

@Suite("Claude Code preflight collector", .serialized)
struct ClaudeCodePreflightReportingTests {
    @Test("a live CDHash mismatch kills and positively reaps the suspended child")
    func liveMismatchIsReaped() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("spaces-claude-preflight-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let executable = root.appendingPathComponent("fixture")
        let marker = root.appendingPathComponent("resumed")
        try "#!/bin/sh\nprintf resumed > '\(marker.path)'\nsleep 120\n"
            .write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700],
                                              ofItemAtPath: executable.path)
        var evidence = spaces_claude_code_preflight_evidence_t()
        var child: pid_t = 0
        let killsBefore = spaces_claude_preflight_killed_before_resume_count_for_testing()
        let started = Date()

        let status = spaces_claude_code_collect_preflight_evidence_for_testing_fixture(
            executable.path, &evidence, rejectingClaudeReport, 3_000, &child)

        #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
        #expect(Date().timeIntervalSince(started) < 1.0)
        #expect(!FileManager.default.fileExists(atPath: marker.path))
        #expect(spaces_claude_preflight_killed_before_resume_count_for_testing() == killsBefore + 1)
        #expect(child > 0)
        errno = 0
        #expect(waitpid(child, nil, WNOHANG) == -1)
        #expect(errno == ECHILD)
        errno = 0
        #expect(kill(child, 0) == -1)
        #expect(errno == ESRCH)
    }

    @Test("a partial nonempty probe configuration is removed after setup failure")
    func partialConfigurationIsRemoved() throws {
        let fixtureRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("spaces-claude-cleanup-fixture-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: fixtureRoot, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: fixtureRoot) }
        let executable = fixtureRoot.appendingPathComponent("fixture")
        try "#!/bin/sh\nexit 0\n".write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700],
                                              ofItemAtPath: executable.path)
        var evidence = spaces_claude_code_preflight_evidence_t()
        var observedRoot = [CChar](repeating: 0, count: Int(PATH_MAX))

        let status = spaces_claude_code_collect_preflight_with_obstructed_config_for_testing_fixture(
            executable.path, &evidence, rejectingClaudeReport, 3_000,
            &observedRoot, observedRoot.count)
        let terminator = observedRoot.firstIndex(of: 0) ?? observedRoot.endIndex
        let createdRoot = String(decoding: observedRoot[..<terminator].map(UInt8.init), as: UTF8.self)
        defer { try? FileManager.default.removeItem(atPath: createdRoot) }

        #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
        #expect(!createdRoot.isEmpty)
        #expect(!FileManager.default.fileExists(atPath: createdRoot))
    }
}
#endif

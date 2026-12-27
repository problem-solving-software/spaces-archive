import Darwin
import Foundation
import Testing
import SpacesXPCSecurity

@Test("diagnostic custody validates inherited fd and fixed artifact files")
func diagnosticCustodyValidatesInheritedFD() throws {
    let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("spaces-codex-diagnostic-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                             attributes: [.posixPermissions: 0o700])
    defer { try? FileManager.default.removeItem(at: root) }
    let fd = root.path.withCString { open($0, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC) }
    #expect(fd >= 0)
    defer { close(fd) }
    let flags = O_RDWR | O_APPEND | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC
    let artifact = spaces_codex_diagnostic_open_fixed_file(
        fd, "observations.spcd", flags, 0o600)
    #expect(artifact >= 0)
    if artifact >= 0 {
        #expect(spaces_codex_diagnostic_validate_artifact_fd(artifact))
        close(artifact)
    }
}

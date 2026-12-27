import Darwin
import Foundation
import SpacesXPCSecurity

/// The installed executable's current six-field identity, as the Host would seal it.
///
/// Built from the shipping report rather than from hand-written constants so a test that presents
/// "the right seal" is presenting the one the production validator would derive. Tests that need a
/// *wrong* seal mutate one field of this.
func installedCodexSealedIdentityForTesting() throws -> spaces_codex_sealed_identity_t {
    var report = spaces_codex_executable_report_t()
    guard spaces_codex_executable_report(&report) else {
        throw CodexSealUnavailable()
    }
    var sealed = spaces_codex_sealed_identity_t()
    withUnsafeMutableBytes(of: &sealed.cdhash) { destination in
        withUnsafeBytes(of: report.cdhash) { source in
            destination.copyMemory(from: source)
        }
    }
    sealed.cdhash_length = report.cdhash_length
    sealed.device = report.device
    sealed.inode = report.inode
    sealed.size = report.size
    sealed.modification_seconds = report.modification_seconds
    sealed.modification_nanoseconds = report.modification_nanoseconds
    return sealed
}

private struct CodexSealUnavailable: Error {}

#if DEBUG
struct CodexProcessRuntimeFixture: ~Copyable {
    let path: String
    private let directory: URL

    init(_ script: String) throws {
        directory = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("spaces-preflight-fixture-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: false
        )
        let executable = directory.appendingPathComponent("runtime")
        try ("#!/bin/bash\n" + script).write(to: executable, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o700], ofItemAtPath: executable.path
        )
        path = executable.path
    }

    deinit {
        try? FileManager.default.removeItem(at: directory)
    }
}

/// Serializes every test that touches the quarantine singleton.
///
/// `.serialized` orders tests *within* one suite but leaves the suites themselves running
/// concurrently, and quarantine is one service-wide singleton: without this, suites enroll over
/// each other's groups and assert against each other's fences. Held for the whole test body, since
/// the fence is observable state and not just a critical section.
private let quarantineSingletonLock = NSLock()

func withQuarantineSingleton<T>(_ body: () throws -> T) rethrows -> T {
    quarantineSingletonLock.lock()
    defer {
        spaces_worker_quarantine_reset_for_testing()
        quarantineSingletonLock.unlock()
    }
    spaces_worker_quarantine_reset_for_testing()
    return try body()
}

/// Drives the tick until the quarantine clears or the attempt budget is spent, so a test asserts
/// an ordered outcome rather than sleeping on a timer.
@discardableResult
func driveQuarantineUntilClear(maximumTicks: Int = 400) -> Bool {
    for _ in 0..<maximumTicks {
        if spaces_worker_quarantine_tick_for_testing() { return true }
        usleep(5000)
    }
    return !spaces_worker_quarantine_is_active_for_testing()
}
#endif

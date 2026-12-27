import Darwin
import Foundation
import SpacesXPCSecurity
import XCTest

final class CodexEnrollmentSettlementTests: XCTestCase {
    func testLiveAccountProbeThatNeverRespondsIsBoundedAndReapedOnce() throws {
        var pipeDescriptors = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&pipeDescriptors), 0)
        let process = Process(); process.executableURL = URL(fileURLWithPath: "/bin/sleep")
        process.arguments = ["60"]; try process.run()
        let supervisor = spaces_codex_enrollment_supervisor_for_real_reap_testing()!
        let started = Date()
        XCTAssertTrue(spaces_codex_enrollment_supervisor_probe_hang_for_testing(
            supervisor, 103, process.processIdentifier, pipeDescriptors[0]
        ))
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.5)
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(supervisor), 1)
        XCTAssertFalse(spaces_codex_enrollment_supervisor_busy_for_testing(supervisor))
        close(pipeDescriptors[1])
        spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor)
        process.waitUntilExit()
    }

    func testConcurrentDisconnectAndCancelClaimRealChildOnce() throws {
        let fixture = try LiveChildFixture(generation: 101, ref: "auth-101")
        defer { fixture.close() }
        let group = DispatchGroup()
        group.enter(); DispatchQueue.global().async {
            _ = fixture.cancel(); group.leave()
        }
        group.enter(); DispatchQueue.global().async {
            spaces_codex_enrollment_supervisor_disconnect_for_testing(fixture.supervisor)
            group.leave()
        }
        XCTAssertEqual(group.wait(timeout: .now() + 3), .success)
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(
            fixture.supervisor), 1)
        XCTAssertEqual(kill(fixture.pid, 0), -1)
        XCTAssertEqual(errno, ESRCH)
    }

    func testConcurrentDisconnectAndTerminalPollClaimRealChildOnce() throws {
        let fixture = try LiveChildFixture(generation: 102, ref: "auth-102")
        defer { fixture.close() }
        let terminal: [UInt8] = [0x08,0x66,0x12,0x08]
            + Array("auth-102".utf8)+[0x18,0x06,0x30,0x01]
        let group = DispatchGroup()
        group.enter(); DispatchQueue.global().async {
            terminal.withUnsafeBytes {
                _ = spaces_codex_enrollment_supervisor_terminal_settle_for_testing(
                    fixture.supervisor,$0.baseAddress,$0.count)
            }
            group.leave()
        }
        group.enter(); DispatchQueue.global().async {
            spaces_codex_enrollment_supervisor_disconnect_for_testing(fixture.supervisor)
            group.leave()
        }
        XCTAssertEqual(group.wait(timeout: .now() + 3), .success)
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(
            fixture.supervisor), 1)
    }
}

private final class LiveChildFixture: @unchecked Sendable {
    let supervisor: UnsafeMutableRawPointer
    let pid: pid_t
    private var descriptors: [Int32]
    let generation: UInt64
    let ref: String
    private let process: Process

    init(generation: UInt64, ref: String) throws {
        self.generation=generation; self.ref=ref
        var mainInput=[Int32](repeating:-1,count:2)
        var mainOutput=[Int32](repeating:-1,count:2)
        var controlInput=[Int32](repeating:-1,count:2)
        var controlOutput=[Int32](repeating:-1,count:2)
        guard pipe(&mainInput)==0,pipe(&mainOutput)==0,
              pipe(&controlInput)==0,pipe(&controlOutput)==0 else { throw POSIXError(.EIO) }
        descriptors=mainInput+mainOutput+controlInput+controlOutput
        process=Process(); process.executableURL=URL(fileURLWithPath:"/bin/sleep")
        process.arguments=["60"]; try process.run(); pid=process.processIdentifier
        supervisor=spaces_codex_enrollment_supervisor_for_real_reap_testing()!
        spaces_codex_enrollment_supervisor_seed_control_for_testing(
            supervisor,generation,ref,pid,controlInput[1],controlOutput[0])
    }

    func cancel() -> Bool {
        let body:[UInt8]=[0x08,UInt8(generation),0x12,UInt8(ref.utf8.count)]
            + Array(ref.utf8)
        return body.withUnsafeBytes {
            spaces_codex_enrollment_supervisor_cancel_for_testing(
                supervisor,$0.baseAddress,$0.count)
        }
    }
    func close() {
        spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor)
        descriptors.forEach { Darwin.close($0) }
        if process.isRunning { process.terminate(); process.waitUntilExit() }
    }
}

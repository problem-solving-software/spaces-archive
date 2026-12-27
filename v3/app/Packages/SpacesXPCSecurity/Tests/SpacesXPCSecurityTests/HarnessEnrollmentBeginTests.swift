import SpacesXPCSecurity
import XCTest

final class HarnessEnrollmentBeginTests: XCTestCase {
    private func run(_ scenario: UInt8) -> spaces_harness_enrollment_begin_test_result_t {
        var result = spaces_harness_enrollment_begin_test_result_t()
        XCTAssertTrue(spaces_harness_enrollment_begin_scenario_for_testing(scenario, &result))
        return result
    }

    func testAdmittedCodexAndClaudeSelectTheirSealAndEnrollmentMode() {
        let codex = run(0), claude = run(1)
        XCTAssertTrue(codex.accepted); XCTAssertTrue(claude.accepted)
        XCTAssertEqual(codex.operation, 20); XCTAssertEqual(claude.operation, 28)
        XCTAssertTrue(codex.expected_spawn_mode); XCTAssertTrue(claude.expected_spawn_mode)
        XCTAssertNotEqual(codex.identity_cdhash.0, claude.identity_cdhash.0)
        XCTAssertEqual(codex.spawn_calls, 1); XCTAssertEqual(claude.spawn_calls, 1)
        XCTAssertEqual(codex.reap_calls, 1); XCTAssertEqual(claude.reap_calls, 1)
        XCTAssertTrue(codex.peer_released); XCTAssertTrue(claude.peer_released)
    }

    func testAdmissionRejectsWrongProviderCrossSealAndBusyWithoutSpawn() {
        for scenario in [UInt8(2), 3, 4] {
            let result = run(scenario)
            XCTAssertFalse(result.accepted)
            XCTAssertEqual(result.spawn_calls, 0)
            XCTAssertEqual(result.reap_calls, 0)
            XCTAssertEqual(result.busy, scenario == 4)
        }
    }

    func testAcceptedBeginRetainsGenerationAndReferenceUntilDisconnect() {
        let result = run(0)
        XCTAssertTrue(result.accepted)
        XCTAssertEqual(result.retained_generation, 9)
        XCTAssertTrue(result.retained_reference)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertTrue(result.peer_released)
    }

    func testPartialSpawnIsReapedAndResponseNeverPublishes() {
        let result = run(5)
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.spawn_calls, 1)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertFalse(result.reply_published)
        XCTAssertTrue(result.reply_withheld_at_reap)
    }

    func testFailedSpawnWithoutPidStillReapsReturnedDescriptors() {
        let result = run(9)
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.spawn_calls, 1)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertFalse(result.reply_published)
        XCTAssertTrue(result.reply_withheld_at_reap)
    }

    func testDisconnectDuringSpawnDiscardsChild() {
        let result = run(6)
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.spawn_calls, 1)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertTrue(result.peer_released)
    }

    func testFailedReapFencesCustody() {
        let result = run(7)
        XCTAssertTrue(result.accepted)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertTrue(result.custody_fenced)
        XCTAssertTrue(result.busy)
    }

    func testDisconnectDuringResponseWithholdsReply() {
        let result = run(8)
        XCTAssertFalse(result.accepted)
        XCTAssertFalse(result.reply_published)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertTrue(result.peer_released)
    }
}

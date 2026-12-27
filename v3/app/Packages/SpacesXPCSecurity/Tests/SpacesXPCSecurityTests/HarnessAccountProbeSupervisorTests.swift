import Foundation
import SpacesXPCSecurity
import XCTest

final class HarnessAccountProbeSupervisorTests: XCTestCase {
    private func run(_ scenario: UInt8) -> spaces_harness_account_probe_test_result_t {
        var result = spaces_harness_account_probe_test_result_t()
        XCTAssertTrue(spaces_harness_account_probe_scenario_for_testing(scenario, &result))
        return result
    }

    func testCodexAndClaudeUseDistinctPreflightSealsAndWorkerModes() {
        let codex = run(0), claude = run(1)
        XCTAssertTrue(codex.accepted); XCTAssertTrue(claude.accepted)
        XCTAssertEqual(codex.operation, 22); XCTAssertEqual(claude.operation, 29)
        XCTAssertNotEqual(codex.identity_cdhash.0, claude.identity_cdhash.0)
        XCTAssertEqual(codex.spawn_calls, 1); XCTAssertEqual(claude.spawn_calls, 1)
        XCTAssertEqual(codex.reap_calls, 1); XCTAssertEqual(claude.reap_calls, 1)
        XCTAssertTrue(codex.nested_probe_rejected); XCTAssertTrue(claude.nested_probe_rejected)
        XCTAssertFalse(codex.busy); XCTAssertFalse(claude.busy)
        XCTAssertTrue(codex.peer_released); XCTAssertTrue(claude.peer_released)
        XCTAssertTrue(codex.result_withheld_at_reap); XCTAssertTrue(claude.result_withheld_at_reap)
    }

    func testAdmissionRejectsStaleSealNonIdleAndActiveEnrollmentWithoutSpawn() {
        for scenario in [UInt8(2), 3, 4] {
            let result = run(scenario)
            XCTAssertFalse(result.accepted)
            XCTAssertEqual(result.spawn_calls, 0)
            XCTAssertEqual(result.busy, scenario == 4)
        }
    }

    func testFailedReapRetainsCustodyAndBlocksSecondProbe() {
        let result = run(5)
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.spawn_calls, 1)
        XCTAssertEqual(result.reap_calls, 1)
        XCTAssertTrue(result.busy)
        XCTAssertTrue(result.second_probe_rejected)
        XCTAssertTrue(result.result_withheld_at_reap)
    }

    func testDisconnectAndMalformedResponseWithholdResultAndReap() {
        for scenario in [UInt8(7), 9] {
            let result = run(scenario)
            XCTAssertFalse(result.accepted)
            XCTAssertEqual(result.spawn_calls, 1)
            XCTAssertEqual(result.reap_calls, 1)
            XCTAssertTrue(result.result_withheld_at_reap)
            XCTAssertTrue(result.peer_released)
            XCTAssertFalse(result.busy)
        }
    }

    func testClaudeRejectsCodexSealEvenWhenBothPreflightsAreReady() {
        let result = run(8)
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.spawn_calls, 0)
    }

    /// The account source the request names selects the Worker lane. Both Claude sources use the
    /// same operation, seal and pinned image; only the one-shot lane differs, so a managed probe
    /// can never read the local account or the reverse.
    func testTheNamedAccountSourceSelectsTheWorkerLane() {
        let managed = run(1), local = run(10)
        XCTAssertTrue(managed.accepted); XCTAssertTrue(local.accepted)
        XCTAssertEqual(managed.operation, 29); XCTAssertEqual(local.operation, 29)
        XCTAssertFalse(managed.local_account_lane)
        XCTAssertTrue(local.local_account_lane)
        XCTAssertEqual(managed.identity_cdhash.0, local.identity_cdhash.0)
        XCTAssertEqual(local.spawn_calls, 1)
        XCTAssertEqual(local.reap_calls, 1)
        XCTAssertTrue(local.nested_probe_rejected)
        XCTAssertTrue(local.result_withheld_at_reap)
        XCTAssertTrue(local.peer_released)
        XCTAssertFalse(local.busy)
    }

    func testClaudePreflightInvalidationDoesNotAffectCodexRegistry() {
        let result = run(6)
        XCTAssertTrue(result.codex_preflight_retained)
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.operation, 0)
        XCTAssertEqual(result.spawn_calls, 0)
        XCTAssertFalse(result.busy)
    }
}

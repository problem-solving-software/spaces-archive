import Darwin
import Foundation
import XCTest
import XPC
@testable import SpacesXPCSecurity

final class ClaudeProfileObservationBrokerTests: XCTestCase {
    private let operation = "spaces.worker.observe-claude-profile.v1"
    private let resultOperation = "spaces.worker.claude-profile-result.v1"
    private let selector = "spaces.provider-state.claude-code.default.v1"

    func testExistingBrokerRouteRecognizesClaudeOperation() {
        XCTAssertTrue(spaces_codex_profile_bootstrap_handles(operation))
        XCTAssertFalse(spaces_codex_profile_bootstrap_handles("spaces.worker.observe-claude-profile.v2"))
        XCTAssertFalse(spaces_codex_profile_bootstrap_handles("spaces.worker.prepare-codex-profile.v1x"))
    }

    func testRequestRequiresExactOperationAndFixedSelectorAndIdleBroker() {
        let request = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(request, "operation", operation)
        xpc_dictionary_set_string(request, "selector", selector)
        XCTAssertTrue(spaces_claude_profile_observation_request_valid_for_testing(request))
        XCTAssertTrue(spaces_claude_profile_observation_admitted_for_testing(request, true))
        XCTAssertFalse(spaces_claude_profile_observation_admitted_for_testing(request, false))

        xpc_dictionary_set_string(request, "selector", "spaces.provider-state.codex.default.v1")
        XCTAssertFalse(spaces_claude_profile_observation_request_valid_for_testing(request))
        xpc_dictionary_set_string(request, "selector", selector)
        xpc_dictionary_set_string(request, "operation", "spaces.worker.prepare-codex-profile.v1")
        XCTAssertFalse(spaces_claude_profile_observation_request_valid_for_testing(request))
        xpc_dictionary_set_string(request, "operation", operation)
        xpc_dictionary_set_string(request, "provider_home", "/tmp/escape")
        XCTAssertFalse(spaces_claude_profile_observation_request_valid_for_testing(request))
    }

    func testReplyParserRequiresExactClaudeReplyAndTwoByteProjection() {
        let reply = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(reply, "operation", resultOperation)
        var body = [UInt8(SPACES_CODEX_PROFILE_BOOTSTRAP_READY.rawValue), 0]
        xpc_dictionary_set_data(reply, "body", &body, body.count)
        var projection = spaces_codex_profile_bootstrap_projection_t()
        XCTAssertTrue(spaces_claude_profile_observation_parse_reply_for_testing(reply, &projection))
        XCTAssertEqual(projection.state, SPACES_CODEX_PROFILE_BOOTSTRAP_READY)

        xpc_dictionary_set_string(reply, "operation", "spaces.worker.codex-profile-result.v1")
        XCTAssertFalse(spaces_claude_profile_observation_parse_reply_for_testing(reply, &projection))
        xpc_dictionary_set_string(reply, "operation", resultOperation)
        xpc_dictionary_set_string(reply, "path", "/secret")
        XCTAssertFalse(spaces_claude_profile_observation_parse_reply_for_testing(reply, &projection))
        xpc_dictionary_set_value(reply, "path", nil)
        body = [UInt8(SPACES_CODEX_PROFILE_BOOTSTRAP_READY.rawValue)]
        xpc_dictionary_set_data(reply, "body", &body, body.count)
        XCTAssertFalse(spaces_claude_profile_observation_parse_reply_for_testing(reply, &projection))
    }
}

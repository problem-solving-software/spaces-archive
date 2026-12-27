import XCTest
import SpacesXPCSecurity

final class IntelligencePromptTransportTests: XCTestCase {
    func testAbandonedCallerCanReleaseBeforeLateReplySettles() {
        var bytes = [UInt8](repeating: 0, count: 16)
        var length = 0
        let box = spaces_intelligence_reply_box_create(&bytes, bytes.count, &length)
        XCTAssertNotNil(box)
        spaces_intelligence_reply_box_abandon(box)
        spaces_intelligence_reply_box_release(box)
        XCTAssertEqual(spaces_intelligence_reply_box_live_count_for_testing(), 1)
        spaces_intelligence_reply_box_settle(box)
        XCTAssertEqual(spaces_intelligence_reply_box_live_count_for_testing(), 0)
    }

    func testAvailabilityRejectsPromptMixedAndUnknownVersion() {
        let message = xpc_dictionary_create_empty()
        var version: UInt8 = 1
        xpc_dictionary_set_data(message, "spaces.intelligence.availability/1", &version, 1)
        XCTAssertTrue(spaces_intelligence_availability_message_is_valid_for_testing(message))
        XCTAssertFalse(spaces_intelligence_message_key_is_valid_for_testing(message))
        xpc_dictionary_set_data(message, "spaces.intelligence.prompt/1", &version, 1)
        XCTAssertFalse(spaces_intelligence_availability_message_is_valid_for_testing(message))
        let unknown = xpc_dictionary_create_empty()
        version = 2
        xpc_dictionary_set_data(unknown, "spaces.intelligence.availability/1", &version, 1)
        XCTAssertFalse(spaces_intelligence_availability_message_is_valid_for_testing(unknown))
    }

    func testOneKeyValidatorAcceptsOnlyOneDataEntry() {
        let good = xpc_dictionary_create_empty()
        var byte: UInt8 = 1
        xpc_dictionary_set_data(good, "spaces.intelligence.prompt/1", &byte, 1)
        XCTAssertTrue(spaces_intelligence_message_key_is_valid_for_testing(good))
        let extra = xpc_dictionary_create_empty()
        xpc_dictionary_set_data(extra, "spaces.intelligence.prompt/1", &byte, 1)
        xpc_dictionary_set_bool(extra, "extra", true)
        XCTAssertFalse(spaces_intelligence_message_key_is_valid_for_testing(extra))
        let wrong = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(wrong, "spaces.intelligence.prompt/1", "wrong")
        XCTAssertFalse(spaces_intelligence_message_key_is_valid_for_testing(wrong))
        XCTAssertFalse(spaces_intelligence_message_key_is_valid_for_testing(xpc_dictionary_create_empty()))
    }

    func testMessageCopyEnforcesRequestLimit() {
        var output: UnsafeMutablePointer<UInt8>?; var length = 0
        let valid = [UInt8](repeating: 7, count: 65_900)
        XCTAssertTrue(valid.withUnsafeBufferPointer {
            spaces_intelligence_message_data_for_testing($0.baseAddress!, $0.count, &output, &length)
        })
        XCTAssertEqual(length, valid.count); free(output); output = nil
        let oversized = [UInt8](repeating: 7, count: 65_901)
        XCTAssertFalse(oversized.withUnsafeBufferPointer {
            spaces_intelligence_message_data_for_testing($0.baseAddress!, $0.count, &output, &length)
        })
    }

    func testReplyCopyRejectsBytesBeyondReplyCapacity() {
        var output: UnsafeMutablePointer<UInt8>?; var length = 0
        let oversized = [UInt8](repeating: 7, count: 262_401)
        XCTAssertFalse(oversized.withUnsafeBufferPointer {
            spaces_intelligence_reply_data_for_testing($0.baseAddress!, $0.count, &output, &length)
        })
    }

    func testReplyBoxAbandonmentAndSettlementAreOrdered() {
        var bytes = [UInt8](repeating: 0, count: 8); var length = 0
        let box = spaces_intelligence_reply_box_create(&bytes, bytes.count, &length)
        XCTAssertNotNil(box)
        XCTAssertEqual(spaces_intelligence_reply_box_live_count_for_testing(), 1)
        spaces_intelligence_reply_box_abandon(box)
        spaces_intelligence_reply_box_settle(box)
        spaces_intelligence_reply_box_release(box)
        XCTAssertEqual(spaces_intelligence_reply_box_live_count_for_testing(), 0)

        let settledBox = spaces_intelligence_reply_box_create(&bytes, bytes.count, &length)
        XCTAssertNotNil(settledBox)
        spaces_intelligence_reply_box_settle(settledBox)
        spaces_intelligence_reply_box_release(settledBox)
        XCTAssertEqual(spaces_intelligence_reply_box_live_count_for_testing(), 0)
    }
}

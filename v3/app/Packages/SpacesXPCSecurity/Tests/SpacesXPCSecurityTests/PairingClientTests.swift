import XCTest
import SpacesXPCSecurity

final class PairingClientTests: XCTestCase {
    func testValidReplyAcceptsSuccessPayloadAndFalseReply() {
        XCTAssertEqual(spaces_pairing_client_valid_reply_for_testing(0), 1)
        XCTAssertEqual(spaces_pairing_client_valid_reply_for_testing(1), 2)
        XCTAssertEqual(spaces_pairing_client_valid_reply_for_testing(9), 1)
    }

    func testValidReplyRejectsMalformedTypesLengthsAndExtraKeys() {
        for variant: UInt32 in [2, 3, 4, 5, 6, 7, 8] {
            XCTAssertEqual(spaces_pairing_client_valid_reply_for_testing(variant), 0, "variant \(variant)")
        }
    }

    func testTranscriptReplyParserAcceptsPendingAndBoundPayloads() {
        XCTAssertEqual(spaces_pairing_client_valid_transcript_reply_for_testing(0), 1)
        XCTAssertEqual(spaces_pairing_client_valid_transcript_reply_for_testing(1), 1)
        XCTAssertEqual(spaces_pairing_client_valid_transcript_reply_for_testing(2), 1)
    }

    func testTranscriptReplyParserRejectsWrongShapeAndFalsePayloads() {
        for variant: UInt32 in [3, 4, 5, 6, 7, 8] {
            XCTAssertEqual(spaces_pairing_client_valid_transcript_reply_for_testing(variant), 0,
                           "variant \(variant)")
        }
    }

    func testTranscriptReadUsesCanonicalCeremonyUIDShape() {
        let valid = "prc_018f4a2b7c3e7d9081b2c3d4e5f60701"
        XCTAssertTrue(spaces_pairing_client_valid_ceremony_uid_for_testing(valid))
        for value in [
            "prc_018f4a2b7c3e7d9081b2c3d4e5f6070",
            "foo_018f4a2b7c3e7d9081b2c3d4e5f60701",
            "prc_018f4a2b7c3eFd9081b2c3d4e5f60701",
            "prc_018f4a2b7c3e6d9081b2c3d4e5f60701",
            "prc_018f4a2b7c3e7d7071b2c3d4e5f60701"
        ] {
            XCTAssertFalse(spaces_pairing_client_valid_ceremony_uid_for_testing(value), value)
        }
    }

    func testApprovalReplyRequiresOneStrictBoolean() {
        XCTAssertEqual(spaces_pairing_client_valid_approval_reply_for_testing(0), 1)
        XCTAssertEqual(spaces_pairing_client_valid_approval_reply_for_testing(1), 2)
        for variant: UInt32 in [2, 3] {
            XCTAssertEqual(spaces_pairing_client_valid_approval_reply_for_testing(variant), 0)
        }
    }

    func testRemoteCloseRetainsCallerOwnershipUntilExplicitClose() {
        XCTAssertTrue(spaces_pairing_client_lifetime_for_testing())
    }
}

import XCTest
import XPC
import SpacesXPCSecurity

final class AuthenticatedPeerTests: XCTestCase {
    func testMissingCodeFileCannotSupplyPeerDigest() {
        var output = [UInt8](repeating: 255, count: 32)
        XCTAssertFalse(spaces_copy_verified_code_file_digest(
            "/nonexistent/spaces-code", "dev.spaceskit.Spaces.worker-runtime", "ABCDE12345", &output))
        XCTAssertEqual(output, [UInt8](repeating: 0, count: 32))
    }
    func testFabricatedMessageCannotAssertSenderIdentity() {
        let message = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(message, "signing_identifier", "dev.spaceskit.Spaces.mac")
        xpc_dictionary_set_string(message, "team_identifier", "ABCDE12345")
        var assertedDigest = [UInt8](repeating: 7, count: 32)
        xpc_dictionary_set_data(message, "ui_peer_sha256", &assertedDigest, assertedDigest.count)
        for object in [message, xpc_string_create("not a received message")] {
            var output = [UInt8](repeating: 255, count: 32)
            XCTAssertFalse(spaces_copy_authenticated_peer_digest(
                object, "dev.spaceskit.Spaces.mac", "ABCDE12345", &output))
            XCTAssertEqual(output, [UInt8](repeating: 0, count: 32))
        }
    }
}

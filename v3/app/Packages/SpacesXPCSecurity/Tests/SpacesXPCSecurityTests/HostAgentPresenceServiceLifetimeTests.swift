import SpacesXPCSecurity
import XCTest

final class HostAgentPresenceServiceLifetimeTests: XCTestCase {
    func testConcurrentStopIsIdempotentAndDrainsActiveCallback() {
        XCTAssertTrue(spaces_host_agent_presence_service_lifetime_for_testing(16))
    }
}

import XCTest
import SpacesXPCSecurity

final class PairingServiceLifetimeTests: XCTestCase {
    func testStopRetainsContextThroughQueuedWorkAndReleasesOnce() {
        XCTAssertTrue(spaces_pairing_service_lifetime_for_testing())
    }
}

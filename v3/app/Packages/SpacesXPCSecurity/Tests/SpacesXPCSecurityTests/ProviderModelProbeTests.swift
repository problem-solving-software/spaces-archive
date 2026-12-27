import Foundation
import SpacesXPCSecurity
import XCTest

final class ProviderModelProbeTests: XCTestCase {
    func testBoundedModelCatalogueAndErrorAreAdmittedSeparately() {
        XCTAssertTrue(valid([8, 1] + model("first") + model("second")))
        XCTAssertTrue(valid([8, 1] + field(4, Array("provider.models_unavailable".utf8))))
        XCTAssertFalse(valid(model("first")))
        XCTAssertFalse(valid([8, 1] + model("first") + field(4, Array("provider.models_unavailable".utf8))))
    }

    func testDuplicateWrongProviderAndMalformedModelAreRejected() {
        XCTAssertFalse(valid([8, 1] + model("first") + model("first")))
        XCTAssertFalse(valid([8, 1] + model("first", provider: "anthropic")))
        XCTAssertFalse(valid([8, 1] + model("bad\nref")))
        XCTAssertFalse(valid([8, 1] + field(3, field(1, Array("openai".utf8)))))
        XCTAssertFalse(valid([8, 1] + field(4, Array("unknown.error".utf8))))
        XCTAssertFalse(valid([8, 1] + Array(0..<65).flatMap { model("m\($0)") }))
    }

    private func model(_ ref: String, provider: String = "openai") -> [UInt8] {
        field(3, field(1, Array(provider.utf8)) + field(2, Array(ref.utf8)) + field(3, Array(ref.utf8)))
    }
    private func field(_ number: UInt8, _ bytes: [UInt8]) -> [UInt8] {
        [number << 3 | 2, UInt8(bytes.count)] + bytes
    }
    private func valid(_ bytes: [UInt8]) -> Bool {
        bytes.withUnsafeBytes { spaces_codex_enrollment_body_valid_for_testing(22, true, $0.baseAddress, $0.count) }
    }
}

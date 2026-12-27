import Darwin
import Foundation
import SpacesXPCSecurity
import XCTest

final class ClaudeCodeAccountProbeBrokerTests: XCTestCase {
    func testClaudeRequestAndProviderNeutralResponseValidation() throws {
        let requestBytes = Data([0x08, 0x09, 0x12, 0x15])
            + Data("anthropic.claude-code".utf8)
            + Data([0x1a, 0x2c])
            + Data("spaces.provider-state.claude-code.default.v1".utf8)
            + Data([0x22, 0x20]) + Data(repeating: 0xa5, count: 32)
        XCTAssertTrue(valid(false, requestBytes))

        XCTAssertTrue(valid(true, Data()))
        XCTAssertTrue(valid(true, Data([0x08, 0x01])))
        XCTAssertTrue(valid(true, Data([0x08, 0x01, 0x12, 0x05]) + Data("Alice".utf8)))
    }

    func testClaudeRequestRejectsCodexRefsUnknownDuplicateAndNoncanonicalBytes() throws {
        let bytes = Data([0x08, 0x09, 0x12, 0x15])
            + Data("anthropic.claude-code".utf8)
            + Data([0x1a, 0x2c])
            + Data("spaces.provider-state.claude-code.default.v1".utf8)
            + Data([0x22, 0x20]) + Data(repeating: 0xa5, count: 32)
        let codex = Data([0x08, 0x09, 0x12, 0x17])
            + Data("openai.codex-app-server".utf8)
            + Data([0x1a, 0x26])
            + Data("spaces.provider-state.codex.default.v1".utf8)
            + Data([0x22, 0x20]) + Data(repeating: 0xa5, count: 32)
        XCTAssertFalse(valid(false, codex))
        XCTAssertFalse(valid(false, bytes + Data([0x28, 0x01])))
        XCTAssertFalse(valid(false, bytes + Data([0x20, 0x01])))
        XCTAssertFalse(valid(false, Data([0x08, 0x81, 0x00]) + bytes.dropFirst(2)))
    }

    func testClaudeProbeInnerWriterUsesOperation29Envelope() throws {
        var descriptors = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(Darwin.pipe(&descriptors), 0)
        defer { close(descriptors[0]); close(descriptors[1]) }
        let body = Data([0x08, 0x01])
        XCTAssertTrue(body.withUnsafeBytes {
            spaces_claude_account_probe_write_inner_for_testing(
                descriptors[1], $0.baseAddress, $0.count)
        })
        var frame = [UInt8](repeating: 0, count: 8)
        let count = frame.withUnsafeMutableBytes { Darwin.read(descriptors[0], $0.baseAddress, $0.count) }
        XCTAssertEqual(count, 8)
        XCTAssertEqual(frame, [0, 29, 0, 0, 0, 2, 0x08, 0x01])
    }

    /// The status probe admits exactly two account sources and reports which one the request
    /// named. Neither is a default for the other, and no third selector is admitted.
    func testClaudeRequestAdmitsBothAccountSourcesAndReportsTheExactOne() throws {
        XCTAssertEqual(source(request(selector: "spaces.provider-state.claude-code.default.v1")), 0)
        XCTAssertEqual(source(request(selector: "spaces.provider-state.claude-code.local-user.v1")), 1)
        for refused in [
            "spaces.provider-state.codex.local-user.v1",
            "spaces.provider-state.codex.default.v1",
            "spaces.provider-state.claude-code.local-user.v2",
            "spaces.provider-state.claude-code.local-user.v1 ",
            "spaces.provider-state.claude-code.local-use",
            "",
        ] {
            XCTAssertEqual(source(request(selector: refused)), -1, refused)
        }
        // A repeated selector field stays refused: the source must be stated exactly once.
        let managed = request(selector: "spaces.provider-state.claude-code.default.v1")
        XCTAssertFalse(valid(false, managed + Data([0x1a, 0x2f])
            + Data("spaces.provider-state.claude-code.local-user.v1".utf8)))
    }

    /// Login keeps the managed selector alone: widening the probe must not widen enrollment.
    func testClaudeEnrollmentStartStillRefusesTheLocalAccountSource() throws {
        func start(selector: String) -> Data {
            let selectorBytes = Data(selector.utf8)
            var body = Data([0x08, 0x09, 0x12, 0x15]) + Data("anthropic.claude-code".utf8)
            body += Data([0x1a, UInt8(selectorBytes.count)]) + selectorBytes
            body += Data([0x22, 0x0f]) + Data("auth.host_login".utf8)
            return body + Data([0x2a, 0x20]) + Data(repeating: 0xa5, count: 32)
        }
        func valid(_ body: Data) -> Bool {
            body.withUnsafeBytes {
                spaces_codex_enrollment_body_valid_for_testing(28, false, $0.baseAddress, $0.count)
            }
        }
        XCTAssertTrue(valid(start(selector: "spaces.provider-state.claude-code.default.v1")))
        XCTAssertFalse(valid(start(selector: "spaces.provider-state.claude-code.local-user.v1")))
    }

    private func request(selector: String) -> Data {
        let selectorBytes = Data(selector.utf8)
        var body = Data([0x08, 0x09, 0x12, 0x15]) + Data("anthropic.claude-code".utf8)
        body += Data([0x1a, UInt8(selectorBytes.count)]) + selectorBytes
        return body + Data([0x22, 0x20]) + Data(repeating: 0xa5, count: 32)
    }

    private func source(_ body: Data) -> Int32 {
        body.withUnsafeBytes {
            spaces_claude_account_probe_request_source_for_testing($0.baseAddress, $0.count)
        }
    }

    private func valid(_ response: Bool, _ body: Data) -> Bool {
        body.withUnsafeBytes {
            spaces_claude_account_probe_body_valid_for_testing(response, $0.baseAddress, $0.count)
        }
    }
}

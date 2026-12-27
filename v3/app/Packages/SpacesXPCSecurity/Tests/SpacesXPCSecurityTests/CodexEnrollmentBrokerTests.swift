import Darwin
import Foundation
import SpacesXPCSecurity
import XCTest

private struct EnrollmentAuthorizationURLVectors: Decodable {
    let origins: [String]
    let accepted: [String]
    let rejected: [String]
}

final class CodexEnrollmentBrokerTests: XCTestCase {
    func testClaudeEnrollmentOperation28AcceptsExactProviderTupleAndResponse() {
        let request = providerStartRequest(
            harness: "anthropic.claude-code",
            provider: "spaces.provider-state.claude-code.default.v1"
        )
        XCTAssertTrue(valid(operation: 28, response: false, bytes: request))

        let url = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback"
        var response = field(1, bytes: Array("claude-auth".utf8))
        response += field(2, bytes: Array(url.utf8))
        response += field(3, bytes: [0x08, 0x01])
        response += [0x20, 0x01]
        XCTAssertTrue(valid(operation: 28, response: true, bytes: response))
    }

    func testClaudeEnrollmentOperation28RejectsCrossProviderAndUnsafeBrowserURLs() {
        XCTAssertFalse(valid(operation: 28, response: false, bytes: providerStartRequest(
            harness: "openai.codex-app-server",
            provider: "spaces.provider-state.codex.default.v1"
        )))

        let badURLs = [
            "https://auth.openai.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
            "https://claude.com/cai/oauth/authorize?code=manual",
            "https://claude.com/cai/oauth/authorize?redirect_uri=https%3A%2F%2Fexample.com%2Fcallback",
        ]
        for url in badURLs {
            var response = field(1, bytes: Array("claude-auth".utf8))
            response += field(2, bytes: Array(url.utf8))
            response += field(3, bytes: [0x08, 0x01])
            response += [0x20, 0x01]
            XCTAssertFalse(valid(operation: 28, response: true, bytes: response), url)
        }
    }

    func testOperation20RemainsCodexOnly() {
        XCTAssertTrue(valid(operation: 20, response: false, bytes: providerStartRequest(
            harness: "openai.codex-app-server",
            provider: "spaces.provider-state.codex.default.v1"
        )))
        XCTAssertFalse(valid(operation: 20, response: false, bytes: providerStartRequest(
            harness: "anthropic.claude-code",
            provider: "spaces.provider-state.claude-code.default.v1"
        )))
    }

    func testAuthorizationURLUsesExactCanonicalClosedOrigins() throws {
        let vectors = try authorizationURLVectors()
        XCTAssertEqual(vectors.origins, ["https://auth.openai.com", "https://chatgpt.com"])
        for url in vectors.accepted {
            XCTAssertTrue(url.withCString {
                spaces_codex_authorization_url_valid_for_testing($0, strlen($0))
            }, url)
        }
        for url in vectors.rejected {
            XCTAssertFalse(url.withCString {
                spaces_codex_authorization_url_valid_for_testing($0, strlen($0))
            }, url)
        }
    }

    func testAuthorizationURLRejectsEncodedDotSegmentsAndEscapedUnsafeScalars() {
        let rejected = [
            "https://auth.openai.com/%2e%2e/authorize",
            "https://auth.openai.com/a/%2E./authorize",
            "https://auth.openai.com/?state=%00",
            "https://auth.openai.com/#state=%7F",
            "https://auth.openai.com/?state=%E2%80%A8",
            "https://chatgpt.com/login?state=%E2%80%A9",
        ]
        for url in rejected {
            XCTAssertFalse(url.withCString {
                spaces_codex_authorization_url_valid_for_testing($0, strlen($0))
            }, url)
        }
    }

    func testAuthorizationURLUsesStrictLexicalComponentsAndUtf8() {
        let rejected = [
            "https://auth.openai.com/a|b", "https://auth.openai.com/a{b}",
            "https://auth.openai.com/a[b]", "https://auth.openai.com/a b",
            "https://auth.openai.com/café", "https://auth.openai.com/%2f",
            "https://auth.openai.com/%3f", "https://auth.openai.com/%5c",
            "https://auth.openai.com/%7E",
            "https://auth.openai.com/%41", "https://auth.openai.com/%2E",
            "https://auth.openai.com/%ff", "https://auth.openai.com/%FF",
            "https://auth.openai.com/%C0%80", "https://auth.openai.com/%C2%80",
            "https://auth.openai.com/%E2%80%A8", "https://auth.openai.com/%",
            "https://auth.openai.com/%GG", "https://auth.openai.com/a#fragment#duplicate",
            "https://auth.openai.com/a%2F..",
        ]
        for url in rejected {
            XCTAssertFalse(url.withCString {
                spaces_codex_authorization_url_valid_for_testing($0, strlen($0))
            }, url)
        }

        let origin = "https://auth.openai.com/"
        let exact = origin + String(repeating: "a", count: 2_048 - origin.utf8.count)
        XCTAssertTrue(exact.withCString {
            spaces_codex_authorization_url_valid_for_testing($0, strlen($0))
        })
        let oversized = origin + String(repeating: "a", count: 2_049 - origin.utf8.count)
        XCTAssertFalse(oversized.withCString {
            spaces_codex_authorization_url_valid_for_testing($0, strlen($0))
        })
    }

    func testInnerDeadlineIsSharedByHeaderAndBody() throws {
        var descriptors = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&descriptors), 0)
        defer { descriptors.forEach { close($0) } }
        let writer = descriptors[1]
        DispatchQueue.global().async {
            usleep(100_000)
            let header: [UInt8] = [0, 21, 0, 0, 0, 1]
            _ = header.withUnsafeBytes { write(writer, $0.baseAddress, $0.count) }
            usleep(100_000)
            var body: UInt8 = 8
            _ = write(writer, &body, 1)
        }
        var length = 0
        var protocolFailure = false
        let started = Date()
        let result = spaces_codex_enrollment_read_inner_deadline_for_testing(
            descriptors[0], 21, &length, 150, &protocolFailure
        )
        XCTAssertNil(result)
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.19)
    }

    private func authorizationURLVectors() throws -> EnrollmentAuthorizationURLVectors {
        var directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while directory.path != "/" {
            let candidate = directory.appendingPathComponent(
                "conformance/fixtures/v1/codex-authorization-url.json"
            )
            if FileManager.default.fileExists(atPath: candidate.path) {
                return try JSONDecoder().decode(
                    EnrollmentAuthorizationURLVectors.self, from: Data(contentsOf: candidate)
                )
            }
            directory.deleteLastPathComponent()
        }
        throw CocoaError(.fileNoSuchFile)
    }
    func testInnerWriterUsesExactFrozenEnvelope() throws {
        var descriptors = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(Darwin.pipe(&descriptors), 0)
        defer {
            close(descriptors[0])
            close(descriptors[1])
        }
        let body = Data([0xaa])
        XCTAssertTrue(body.withUnsafeBytes {
            spaces_codex_enrollment_write_inner_for_testing(
                descriptors[1], 24, $0.baseAddress, $0.count
            )
        })
        var frame = [UInt8](repeating: 0, count: 7)
        let count = frame.withUnsafeMutableBytes {
            Darwin.read(descriptors[0], $0.baseAddress, $0.count)
        }
        XCTAssertEqual(count, 7)
        XCTAssertEqual(frame, [0, 24, 0, 0, 0, 1, 0xaa])
    }

    func testClosedBodiesRejectUnknownDuplicateAndCrossFieldInvalidValues() {
        XCTAssertTrue(valid(operation: 22, response: true, bytes: []))
        let completed: [UInt8] = [
            0x08, 0x01, 0x12, 0x01, 0x61, 0x18, 0x04, 0x20, 0x01, 0x30, 0x01,
        ]
        XCTAssertTrue(valid(operation: 24, response: true, bytes: completed))
        XCTAssertFalse(valid(operation: 24, response: true, bytes: completed + [0x40, 0x01]))
        XCTAssertFalse(valid(
            operation: 24, response: true,
            bytes: [0x08, 0x01, 0x12, 0x01, 0x61, 0x18, 0x04]
        ))
        XCTAssertFalse(valid(operation: 21, response: false, bytes: [0x08, 0x01, 0x08, 0x01]))
        XCTAssertFalse(valid(
            operation: 24, response: false,
            bytes: [0x08, 0x01, 0x12, 0x01, 0x61, 0x18, 0x00]
        ))
        XCTAssertFalse(valid(
            operation: 24, response: true,
            bytes: [0x08, 0x01, 0x12, 0x01, 0x61, 0x18, 0x07, 0x30, 0x01,
                    0x3a, 0x08] + Array("invented".utf8)
        ))
        XCTAssertFalse(valid(
            operation: 20, response: true,
            bytes: [0x0a, 0x01, 0x61, 0x12, 0x01, 0x78,
                    0x1a, 0x06, 0x10, 0x80, 0x94, 0xeb, 0xdc, 0x03, 0x20, 0x01]
        ))
    }

    func testMainReaderRequiresEOFAndRejectsTrailingBytes() throws {
        func read(_ bytes: [UInt8]) -> Data? {
            var descriptors = [Int32](repeating: -1, count: 2)
            guard Darwin.pipe(&descriptors) == 0 else { return nil }
            _ = bytes.withUnsafeBytes { Darwin.write(descriptors[1], $0.baseAddress, $0.count) }
            close(descriptors[1])
            defer { close(descriptors[0]) }
            var length = 0
            guard let body = spaces_codex_enrollment_read_inner_main_for_testing(
                descriptors[0], 22, &length
            ) else { return nil }
            defer { free(body) }
            return Data(bytes: body, count: length)
        }
        XCTAssertEqual(read([0, 22, 0, 0, 0, 0]), Data())
        XCTAssertNil(read([0, 22, 0, 0, 0, 0, 0xff]))
    }

    func testCancelReceiptUsesCanonicalVarintForMaximumAuthenticationRef() {
        let authenticationRef = String(repeating: "a", count: 128)
        var length = 0
        let body = authenticationRef.withCString {
            spaces_codex_enrollment_cancel_response_for_testing(1, $0, &length)
        }
        XCTAssertNotNil(body)
        defer { free(body) }
        let bytes = [UInt8](Data(bytes: body!, count: length))
        XCTAssertEqual(Array(bytes[2...4]), [0x12, 0x80, 0x01])
        XCTAssertTrue(valid(operation: 21, response: true, bytes: bytes))
    }

    func testCancelBuildsCorrelatedRetainedOperation24Terminal() {
        var length = 0
        let body = "auth-41".withCString {
            spaces_codex_enrollment_cancel_terminal_for_testing(41, $0, &length)
        }
        XCTAssertNotNil(body)
        defer { free(body) }
        let bytes = [UInt8](Data(bytes: body!, count: length))
        XCTAssertTrue(valid(operation: 24, response: true, bytes: bytes))
        XCTAssertEqual(bytes.suffix(4), [0x18, 0x05, 0x30, 0x01])
    }

    func testDisconnectFencesLiveGenerationUntilExactReapAndRetainsTerminal() throws {
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(false))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_seed_for_testing(supervisor, 41, "auth-41", 9001)
        spaces_codex_enrollment_supervisor_disconnect_for_testing(supervisor)
        XCTAssertTrue(spaces_codex_enrollment_supervisor_busy_for_testing(supervisor))
        XCTAssertEqual(spaces_codex_enrollment_supervisor_generation_for_testing(supervisor), 41)

        spaces_codex_enrollment_supervisor_set_reap_for_testing(supervisor, true)
        spaces_codex_enrollment_supervisor_disconnect_for_testing(supervisor)
        XCTAssertTrue(spaces_codex_enrollment_supervisor_busy_for_testing(supervisor),
            "terminal replay keeps the generation owned until acknowledgement")
        XCTAssertTrue(spaces_codex_enrollment_supervisor_has_terminal_for_testing(supervisor))
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(supervisor), 2)
    }

    func testDisconnectPreservesEveryRetainedTerminalByteIdentically() throws {
        let prefix: [UInt8] = [0x08, 0x29, 0x12, 0x07] + Array("auth-41".utf8)
        let terminals: [[UInt8]] = [
            prefix + [0x18, 0x04, 0x20, 0x01, 0x30, 0x01],
            prefix + [0x18, 0x05, 0x30, 0x01],
            prefix + [0x18, 0x06, 0x30, 0x01],
            prefix + [0x18, 0x07, 0x30, 0x01, 0x3a, 0x1b]
                + Array("provider_protocol_violation".utf8),
        ]
        for terminal in terminals {
            let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
            defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
            spaces_codex_enrollment_supervisor_seed_for_testing(supervisor, 41, "auth-41", 9010)
            terminal.withUnsafeBytes {
                spaces_codex_enrollment_supervisor_seed_terminal_for_testing(
                    supervisor, $0.baseAddress, $0.count
                )
            }
            spaces_codex_enrollment_supervisor_disconnect_for_testing(supervisor)
            var length = 0
            let copied = try XCTUnwrap(
                spaces_codex_enrollment_supervisor_copy_terminal_for_testing(supervisor, &length)
            )
            XCTAssertEqual(Data(bytes: copied, count: length), Data(terminal))
            free(copied)
            let replay = try XCTUnwrap(spaces_codex_enrollment_supervisor_poll_cached_for_testing(
                supervisor, 41, "auth-41", false, &length
            ))
            XCTAssertEqual(Data(bytes: replay, count: length), Data(terminal))
            free(replay)
            let acknowledged = try XCTUnwrap(
                spaces_codex_enrollment_supervisor_poll_cached_for_testing(
                    supervisor, 41, "auth-41", true, &length
                )
            )
            XCTAssertEqual(Data(bytes: acknowledged, count: length), Data(terminal))
            free(acknowledged)
            let tombstoneReplay = try XCTUnwrap(
                spaces_codex_enrollment_supervisor_poll_cached_for_testing(
                    supervisor, 41, "auth-41", false, &length
                )
            )
            defer { free(tombstoneReplay) }
            XCTAssertEqual(Data(bytes: tombstoneReplay, count: length), Data(terminal))
        }
    }

    func testRefAbsentCancelRequiresExactRecordedOrphanGeneration() throws {
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_record_orphan_for_testing(supervisor, 73)
        XCTAssertFalse(cancel(supervisor, generation: 72))
        spaces_codex_enrollment_supervisor_seed_for_testing(supervisor, 74, "auth-74", 9005)
        XCTAssertTrue(cancel(supervisor, generation: 73))
        XCTAssertEqual(spaces_codex_enrollment_supervisor_generation_for_testing(supervisor), 74,
            "predecessor orphan cleanup must not release its successor")
        XCTAssertFalse(cancel(supervisor, generation: 74),
            "an active authenticated successor is never ref-absent")
        XCTAssertFalse(cancel(supervisor, generation: 75))
    }

    func testResponsiveCancelIsDeliveredBeforeNativeReap() throws {
        var input = [Int32](repeating: -1, count: 2)
        var output = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&input), 0)
        XCTAssertEqual(pipe(&output), 0)
        defer { input.forEach { close($0) }; output.forEach { close($0) } }
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_seed_control_for_testing(
            supervisor, 81, "auth-81", 9002, input[1], output[0]
        )
        let inputRead = input[0]
        let outputWrite = output[1]
        let responder = expectation(description: "runtime received cancel")
        DispatchQueue.global().async {
            defer { responder.fulfill() }
            var header = [UInt8](repeating: 0, count: 6)
            _ = header.withUnsafeMutableBytes { read(inputRead, $0.baseAddress, 6) }
            XCTAssertEqual(Array(header.prefix(2)), [0, 21])
            XCTAssertEqual(Array(header.suffix(4)), [0, 0, 0, 11])
            var body = [UInt8](repeating: 0, count: 11)
            _ = body.withUnsafeMutableBytes { read(inputRead, $0.baseAddress, 11) }
            XCTAssertEqual(body, [0x08, 0x51, 0x12, 0x07] + Array("auth-81".utf8))
            let response: [UInt8] = [0, 21, 0, 0, 0, 13,
                0x08, 0x51, 0x12, 0x07] + Array("auth-81".utf8) + [0x18, 0x01]
            _ = response.withUnsafeBytes { write(outputWrite, $0.baseAddress, $0.count) }
        }
        XCTAssertTrue(cancel(supervisor, generation: 81, ref: "auth-81"))
        wait(for: [responder], timeout: 1)
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(supervisor), 1)
    }

    func testResponsiveCancelPreservesAuthoritativeExpiredTerminal() throws {
        var input = [Int32](repeating: -1, count: 2)
        var output = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&input), 0); XCTAssertEqual(pipe(&output), 0)
        defer { input.forEach { close($0) }; output.forEach { close($0) } }
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_seed_control_for_testing(
            supervisor, 85, "auth-85", 9011, input[1], output[0]
        )
        let inputRead=input[0],outputWrite=output[1]
        let responder=expectation(description: "cancel then terminal poll")
        DispatchQueue.global().async {
            defer { responder.fulfill() }
            var cancel=[UInt8](repeating:0,count:17)
            _=cancel.withUnsafeMutableBytes { read(inputRead,$0.baseAddress,$0.count) }
            let cancelReply:[UInt8]=[0,21,0,0,0,13,0x08,0x55,0x12,0x07]
                + Array("auth-85".utf8)+[0x18,0x01]
            _=cancelReply.withUnsafeBytes { write(outputWrite,$0.baseAddress,$0.count) }
            var poll=[UInt8](repeating:0,count:17)
            _=poll.withUnsafeMutableBytes { read(inputRead,$0.baseAddress,$0.count) }
            XCTAssertEqual(Array(poll.prefix(2)),[0,24])
            let terminalBody:[UInt8]=[0x08,0x55,0x12,0x07]
                + Array("auth-85".utf8)+[0x18,0x06,0x30,0x01]
            let header:[UInt8]=[0,24,0,0,0,UInt8(terminalBody.count)]
            _=(header+terminalBody).withUnsafeBytes {
                write(outputWrite,$0.baseAddress,$0.count)
            }
        }
        XCTAssertTrue(cancel(supervisor,generation:85,ref:"auth-85"))
        wait(for:[responder],timeout:1)
        var length=0
        let replay=try XCTUnwrap(spaces_codex_enrollment_supervisor_poll_cached_for_testing(
            supervisor,85,"auth-85",false,&length))
        defer { free(replay) }
        let expected:[UInt8]=[0x08,0x55,0x12,0x07]
            + Array("auth-85".utf8)+[0x18,0x06,0x30,0x01]
        XCTAssertEqual(Data(bytes:replay,count:length),Data(expected))
    }

    func testHungControlCancelBypassesRuntimeAndStillReaps() throws {
        var input = [Int32](repeating: -1, count: 2)
        var output = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&input), 0)
        XCTAssertEqual(pipe(&output), 0)
        defer { input.forEach { close($0) }; output.forEach { close($0) } }
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_seed_control_for_testing(
            supervisor, 82, "auth-82", 9003, input[1], output[0]
        )
        let started = Date()
        XCTAssertTrue(cancel(supervisor, generation: 82, ref: "auth-82"))
        XCTAssertLessThan(Date().timeIntervalSince(started), 1)
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(supervisor), 1)
    }

    func testCancelBypassesBusyPollFIFOAndSettlesCleanup() throws {
        var input = [Int32](repeating: -1, count: 2)
        var output = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&input), 0)
        XCTAssertEqual(pipe(&output), 0)
        defer { input.forEach { close($0) }; output.forEach { close($0) } }
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_seed_control_for_testing(
            supervisor, 83, "auth-83", 9004, input[1], output[0]
        )
        spaces_codex_enrollment_supervisor_lock_control_for_testing(supervisor)
        let started = Date()
        XCTAssertTrue(cancel(supervisor, generation: 83, ref: "auth-83"))
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.5)
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(supervisor), 1)
        spaces_codex_enrollment_supervisor_unlock_control_for_testing(supervisor)
    }

    func testMalformedRuntimeCancelStillReleasesPositivelyReapedCustody() throws {
        var input = [Int32](repeating: -1, count: 2)
        var output = [Int32](repeating: -1, count: 2)
        XCTAssertEqual(pipe(&input), 0)
        XCTAssertEqual(pipe(&output), 0)
        defer { input.forEach { close($0) }; output.forEach { close($0) } }
        let supervisor = try XCTUnwrap(spaces_codex_enrollment_supervisor_for_testing(true))
        defer { spaces_codex_enrollment_supervisor_destroy_for_testing(supervisor) }
        spaces_codex_enrollment_supervisor_seed_control_for_testing(
            supervisor, 84, "auth-84", 9006, input[1], output[0]
        )
        let inputRead = input[0]
        let outputWrite = output[1]
        let responder = expectation(description: "malformed runtime response")
        DispatchQueue.global().async {
            defer { responder.fulfill() }
            var request = [UInt8](repeating: 0, count: 17)
            _ = request.withUnsafeMutableBytes { read(inputRead, $0.baseAddress, $0.count) }
            let wrongOperation: [UInt8] = [0, 24, 0, 0, 0, 0]
            _ = wrongOperation.withUnsafeBytes { write(outputWrite, $0.baseAddress, $0.count) }
        }
        XCTAssertFalse(cancel(supervisor, generation: 84, ref: "auth-84"))
        wait(for: [responder], timeout: 1)
        XCTAssertFalse(spaces_codex_enrollment_supervisor_busy_for_testing(supervisor))
        XCTAssertEqual(spaces_codex_enrollment_supervisor_reap_calls_for_testing(supervisor), 1)
    }

    private func valid(operation: UInt16, response: Bool, bytes: [UInt8]) -> Bool {
        bytes.withUnsafeBytes {
            spaces_codex_enrollment_body_valid_for_testing(
                operation, response, $0.baseAddress, $0.count
            )
        }
    }

    private func providerStartRequest(harness: String, provider: String) -> [UInt8] {
        var result = [UInt8]([0x08, 0x01])
        result += field(2, bytes: Array(harness.utf8))
        result += field(3, bytes: Array(provider.utf8))
        result += field(4, bytes: Array("auth.host_login".utf8))
        result += field(5, bytes: Array(repeating: 0, count: 32))
        return result
    }

    private func field(_ number: UInt8, bytes: [UInt8]) -> [UInt8] {
        [number << 3 | 0x02, UInt8(bytes.count)] + bytes
    }


    private func cancel(
        _ supervisor: UnsafeMutableRawPointer, generation: UInt64, ref: String? = nil
    ) -> Bool {
        var bytes: [UInt8] = [0x08, UInt8(generation)]
        if let ref { bytes += [0x12, UInt8(ref.utf8.count)] + Array(ref.utf8) }
        return bytes.withUnsafeBytes {
            spaces_codex_enrollment_supervisor_cancel_for_testing(
                supervisor, $0.baseAddress, $0.count
            )
        }
    }
}

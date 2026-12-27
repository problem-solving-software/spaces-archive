import Darwin
import Foundation
import XCTest
import XPC
@testable import SpacesXPCSecurity

final class CodexProfileBootstrapBrokerTests: XCTestCase {
    private let operation = "spaces.worker.prepare-codex-profile.v1"
    private let resultOperation = "spaces.worker.codex-profile-result.v1"
    private let selector = "spaces.provider-state.codex.default.v1"

    func testRequestRequiresExactOperationAndFixedSelectorOnly() {
        let request = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(request, "operation", operation)
        xpc_dictionary_set_string(request, "selector", selector)
        XCTAssertTrue(spaces_codex_profile_bootstrap_request_valid_for_testing(request))
        XCTAssertTrue(spaces_codex_profile_bootstrap_admitted_for_testing(request, true))
        XCTAssertFalse(spaces_codex_profile_bootstrap_admitted_for_testing(request, false),
            "an active provider or enrollment generation refuses bootstrap")

        xpc_dictionary_set_string(request, "provider_home", "/tmp/escape")
        XCTAssertFalse(spaces_codex_profile_bootstrap_request_valid_for_testing(request))
        xpc_dictionary_set_value(request, "provider_home", nil)
        xpc_dictionary_set_string(request, "selector", "codex/caller-choice")
        XCTAssertFalse(spaces_codex_profile_bootstrap_request_valid_for_testing(request))
    }

    func testReplyParserAcceptsOnlyClosedPathFreeProjection() {
        for (bytes, expected) in [
            ([UInt8(0), 0], SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN),
            ([1, 0], SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT),
            ([2, 0], SPACES_CODEX_PROFILE_BOOTSTRAP_PARTIAL),
            ([3, 1], SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE),
            ([4, 0], SPACES_CODEX_PROFILE_BOOTSTRAP_READY),
        ] {
            let reply = xpc_dictionary_create_empty()
            xpc_dictionary_set_string(reply, "operation", resultOperation)
            xpc_dictionary_set_data(reply, "body", bytes, bytes.count)
            var projection = spaces_codex_profile_bootstrap_projection_t()
            XCTAssertTrue(spaces_codex_profile_bootstrap_parse_reply_for_testing(
                reply, &projection
            ))
            XCTAssertEqual(projection.state, expected)
        }
    }

    func testReplyParserRejectsMalformedExtraAndOpenReasonValues() {
        let reply = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(reply, "operation", resultOperation)
        var invalid = [UInt8(4), 1]
        xpc_dictionary_set_data(reply, "body", &invalid, invalid.count)
        var projection = spaces_codex_profile_bootstrap_projection_t()
        XCTAssertFalse(spaces_codex_profile_bootstrap_parse_reply_for_testing(reply, &projection))

        xpc_dictionary_set_string(reply, "path", "/secret")
        XCTAssertFalse(spaces_codex_profile_bootstrap_parse_reply_for_testing(reply, &projection))
        xpc_dictionary_set_value(reply, "path", nil)
        invalid = [5, 0, 0]
        xpc_dictionary_set_data(reply, "body", &invalid, invalid.count)
        XCTAssertFalse(spaces_codex_profile_bootstrap_parse_reply_for_testing(reply, &projection))
    }

    func testBootstrapCreatesAbsentButNeverRepairsPartialOrUnsafe() throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        XCTAssertNotNil(realpath(FileManager.default.temporaryDirectory.path, &resolved))
        let temporaryRoot = String(decoding: resolved.prefix { $0 != 0 }.map {
            UInt8(bitPattern: $0)
        }, as: UTF8.self)
        let root = URL(fileURLWithPath: temporaryRoot).appendingPathComponent(UUID().uuidString)
        let parent = root.appendingPathComponent("parent")
        let profile = parent.appendingPathComponent("default-v1")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        chmod(parent.path, 0o700)
        let ready = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid())
        }
        XCTAssertEqual(ready.state, SPACES_CODEX_PROFILE_BOOTSTRAP_READY)
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: profile.path)),
            [".codex", "tmp"])

        try FileManager.default.removeItem(at: profile.appendingPathComponent("tmp"))
        let partial = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid())
        }
        XCTAssertEqual(partial.state, SPACES_CODEX_PROFILE_BOOTSTRAP_PARTIAL)
        XCTAssertFalse(FileManager.default.fileExists(
            atPath: profile.appendingPathComponent("tmp").path
        ))
        try Data([1]).write(to: profile.appendingPathComponent(".codex/auth.json"))
        let unsafe = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid())
        }
        XCTAssertEqual(unsafe.state, SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE)
        XCTAssertEqual(unsafe.reason, SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL)
        XCTAssertTrue(FileManager.default.fileExists(
            atPath: profile.appendingPathComponent(".codex/auth.json").path
        ))
    }

    func testBootstrapProjectsExactOwnerModeAndSymlinkReasonsWithoutRepair() throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        XCTAssertNotNil(realpath(FileManager.default.temporaryDirectory.path, &resolved))
        let temporaryRoot = String(decoding: resolved.prefix { $0 != 0 }.map {
            UInt8(bitPattern: $0)
        }, as: UTF8.self)
        let root = URL(fileURLWithPath: temporaryRoot).appendingPathComponent(UUID().uuidString)
        let parent = root.appendingPathComponent("parent")
        let profile = parent.appendingPathComponent("default-v1")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        chmod(parent.path, 0o700)
        _ = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid())
        }
        let owner = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid() &+ 1)
        }
        XCTAssertEqual(owner.reason, SPACES_CODEX_PROFILE_REASON_OWNER)
        let codex = profile.appendingPathComponent(".codex")
        chmod(codex.path, 0o755)
        let mode = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid())
        }
        XCTAssertEqual(mode.reason, SPACES_CODEX_PROFILE_REASON_MODE)
        XCTAssertEqual((try FileManager.default.attributesOfItem(
            atPath: codex.path)[.posixPermissions] as? NSNumber)?.intValue, 0o755)
        try FileManager.default.removeItem(at: codex)
        try FileManager.default.createSymbolicLink(at: codex, withDestinationURL: parent)
        let symlink = profile.path.withCString {
            spaces_prepare_codex_profile_bootstrap_at_for_testing($0, geteuid())
        }
        XCTAssertEqual(symlink.reason, SPACES_CODEX_PROFILE_REASON_SYMLINK)
    }
}

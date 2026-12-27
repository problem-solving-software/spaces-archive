import Darwin
import SpacesXPCSecurity
import Testing

@_silgen_name("spaces_worker_provider_seal_environment_build_for_testing")
private func buildProviderSealEnvironment(
    _ selector: UnsafePointer<CChar>,
    _ identity: UnsafePointer<spaces_codex_sealed_identity_t>,
    _ output: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Bool
@_silgen_name("spaces_worker_reply_is_persistent_claude_code_unavailable_for_testing")
private func isPersistentClaudeCodeUnavailable(_ reply: xpc_object_t) -> Bool
@_silgen_name("spaces_worker_make_persistent_claude_code_unavailable_reply_for_testing")
private func makePersistentClaudeCodeUnavailable() -> xpc_object_t
@_silgen_name("spaces_worker_broker_client_start_persistent_claude_code")
private func startPersistentClaudeCode(
    _ client: OpaquePointer?, _ generation: UInt64,
    _ body: UnsafeRawPointer?, _ bodyLength: Int,
    _ workerRef: UnsafePointer<CChar>, _ algorithm: UnsafePointer<CChar>,
    _ publicKey: UnsafeRawPointer?, _ publicKeyLength: Int,
    _ providerStateRef: UnsafePointer<CChar>,
    _ identity: UnsafePointer<spaces_codex_sealed_identity_t>,
    _ reply: UnsafeMutablePointer<UnsafeMutableRawPointer?>,
    _ replyLength: UnsafeMutablePointer<Int>
) -> Int32

@Suite("Persistent Claude Code broker start")
struct PersistentClaudeCodeStartTests {
    private static let claudeOperation =
        "spaces.worker.start-persistent-claude-code.v1"
    private static let codexOperation =
        "spaces.worker.start-persistent-codex.v1"

    private static func request(prefix: String, operation: String) -> xpc_object_t {
        let message = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(message, "operation", operation)
        xpc_dictionary_set_uint64(message, "generation", 77)
        xpc_dictionary_set_uint64(message, "sequence", 1)
        [UInt8(1)].withUnsafeBytes {
            xpc_dictionary_set_data(message, "body", $0.baseAddress, $0.count)
        }
        xpc_dictionary_set_string(message, "worker_ref", "spaces.worker.runtime-v1")
        xpc_dictionary_set_string(message, "host_signing_algorithm", "ed25519")
        [UInt8](repeating: 2, count: 32).withUnsafeBytes {
            xpc_dictionary_set_data(message, "host_public_key", $0.baseAddress, $0.count)
        }
        xpc_dictionary_set_string(
            message, "provider_state_ref",
            prefix == "claude_code"
                ? "spaces.provider-state.claude-code.default.v1"
                : "spaces.provider-state.codex.default.v1")
        [UInt8](repeating: 3, count: 20).withUnsafeBytes {
            xpc_dictionary_set_data(message, "\(prefix)_cdhash", $0.baseAddress, $0.count)
        }
        for (key, value) in [
            ("device", UInt64(4)), ("inode", 5), ("size", 6),
            ("modification_seconds", 7), ("modification_nanoseconds", 8),
        ] {
            xpc_dictionary_set_uint64(message, "\(prefix)_\(key)", value)
        }
        return message
    }

    @Test("each persistent operation accepts only its provider identity keys")
    func providerSpecificKeys() {
        #expect(spaces_worker_exact_keys_for_testing(
            Self.request(prefix: "claude_code", operation: Self.claudeOperation),
            Self.claudeOperation, true, true))
        #expect(!spaces_worker_exact_keys_for_testing(
            Self.request(prefix: "codex", operation: Self.claudeOperation),
            Self.claudeOperation, true, true))
        #expect(!spaces_worker_exact_keys_for_testing(
            Self.request(prefix: "claude_code", operation: Self.codexOperation),
            Self.codexOperation, true, true))

        let mixed = Self.request(prefix: "claude_code", operation: Self.claudeOperation)
        for key in ["inode", "size", "modification_seconds"] {
            xpc_dictionary_set_value(mixed, "claude_code_\(key)", nil)
            xpc_dictionary_set_uint64(mixed, "codex_\(key)", 5)
        }
        #expect(!spaces_worker_exact_keys_for_testing(
            mixed, Self.claudeOperation, true, true))

        let wrongType = Self.request(prefix: "claude_code", operation: Self.claudeOperation)
        xpc_dictionary_set_string(wrongType, "claude_code_device", "4")
        #expect(!spaces_worker_exact_keys_for_testing(
            wrongType, Self.claudeOperation, true, true))
    }

    @Test("Claude seal environment has six exact prefixed values")
    func sealEnvironment() {
        var identity = spaces_codex_sealed_identity_t()
        withUnsafeMutableBytes(of: &identity.cdhash) { bytes in
            bytes.copyBytes(from: [UInt8](repeating: 0xab, count: 20))
        }
        identity.cdhash_length = 20
        identity.device = 1
        identity.inode = 2
        identity.size = 3
        identity.modification_seconds = 4
        identity.modification_nanoseconds = 5

        let entries = UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>.allocate(capacity: 6)
        entries.initialize(repeating: nil, count: 6)
        defer {
            for index in 0..<6 { free(entries[index]) }
            entries.deallocate()
        }
        #expect(buildProviderSealEnvironment(
            "spaces.provider-state.claude-code.default.v1", &identity, entries))
        let values = (0..<6).map { String(cString: entries[$0]!) }
        #expect(values == [
            "SPACES_CLAUDE_CODE_SEALED_CDHASH_HEX=" + String(repeating: "ab", count: 20),
            "SPACES_CLAUDE_CODE_SEALED_DEVICE=1",
            "SPACES_CLAUDE_CODE_SEALED_INODE=2",
            "SPACES_CLAUDE_CODE_SEALED_SIZE=3",
            "SPACES_CLAUDE_CODE_SEALED_MTIME_SECONDS=4",
            "SPACES_CLAUDE_CODE_SEALED_MTIME_NANOSECONDS=5",
        ])
    }

    @Test("Claude unavailable shape is provider-specific")
    func unavailableShape() {
        let reply = makePersistentClaudeCodeUnavailable()
        #expect(isPersistentClaudeCodeUnavailable(reply))
        #expect(!spaces_worker_reply_is_persistent_codex_unavailable_for_testing(reply))
    }

    @Test("Claude client rejects malformed identity and the Codex selector")
    func clientValidation() {
        var identity = spaces_codex_sealed_identity_t()
        identity.cdhash_length = 19
        var reply: UnsafeMutableRawPointer?
        var replyLength = 0
        let body = [UInt8(1)]
        let key = [UInt8](repeating: 2, count: 32)
        let malformed = body.withUnsafeBytes { bodyBytes in
            key.withUnsafeBytes { keyBytes in
                startPersistentClaudeCode(
                    nil, 77, bodyBytes.baseAddress, bodyBytes.count,
                    "spaces.worker.runtime-v1", "ed25519",
                    keyBytes.baseAddress, keyBytes.count,
                    "spaces.provider-state.claude-code.default.v1", &identity,
                    &reply, &replyLength)
            }
        }
        #expect(malformed == EX_USAGE)
        identity.cdhash_length = 20
        let wrongSelector = body.withUnsafeBytes { bodyBytes in
            key.withUnsafeBytes { keyBytes in
                startPersistentClaudeCode(
                    nil, 77, bodyBytes.baseAddress, bodyBytes.count,
                    "spaces.worker.runtime-v1", "ed25519",
                    keyBytes.baseAddress, keyBytes.count,
                    "spaces.provider-state.codex.default.v1", &identity,
                    &reply, &replyLength)
            }
        }
        #expect(wrongSelector == EX_PROTOCOL)
    }
}

import Testing
import XPC
@testable import SpacesXPCSecurity

@Suite("HostAgent presence peer provenance")
struct HostAgentPresencePeerTests {
    @Test("missing candidate never produces a peer digest")
    func missingCandidateRefused() {
        let message = xpc_dictionary_create_empty()
        var digest = Array(repeating: UInt8(0xA5), count: 32)
        let accepted = digest.withUnsafeMutableBufferPointer { digestBuffer in
            spaces_copy_presence_peer_digest(
                message,
                "dev.spaceskit.Spaces.mac",
                "ABCDE12345",
                nil,
                digestBuffer.baseAddress!
            )
        }
        #expect(!accepted)
        #expect(digest == Array(repeating: UInt8(0), count: 32))
    }

    @Test("a fabricated dictionary never produces a peer digest")
    func fabricatedMessageRefused() {
        let message = xpc_dictionary_create_empty()
        let candidate = Array(repeating: UInt8(0xA5), count: 20)
        var digest = Array(repeating: UInt8(0xA5), count: 32)
        let accepted = candidate.withUnsafeBufferPointer { candidateBuffer in
            digest.withUnsafeMutableBufferPointer { digestBuffer in
                spaces_copy_presence_peer_digest(
                    message,
                    "dev.spaceskit.Spaces.mac",
                    "ABCDE12345",
                    candidateBuffer.baseAddress!,
                    digestBuffer.baseAddress!
                )
            }
        }
        #expect(!accepted)
        #expect(digest == Array(repeating: UInt8(0), count: 32))
    }
}

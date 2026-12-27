import Darwin
import SpacesXPCSecurity
import Testing

@_silgen_name("spaces_worker_persistent_codex_selection_for_testing")
private func persistentCodexSelection(
    _ selector: UnsafePointer<CChar>, _ providerGoverned: Bool
) -> Int32

@_silgen_name("spaces_worker_codex_observer_selection_for_testing")
private func codexObserverSelection(
    _ operation: UnsafePointer<CChar>, _ selector: UnsafePointer<CChar>,
    _ providerGoverned: Bool
) -> Bool

@Suite("Persistent Codex selector binding")
struct PersistentCodexSelectorTests {
    private let managed = "spaces.provider-state.codex.default.v1"
    private let local = "spaces.provider-state.codex.local-user.v1"

    private func request(selector: String, marker: Bool?) -> xpc_object_t {
        let message = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(message, "operation", "spaces.worker.start-persistent-codex.v1")
        xpc_dictionary_set_uint64(message, "generation", 1)
        xpc_dictionary_set_uint64(message, "sequence", 1)
        [UInt8(1)].withUnsafeBytes { xpc_dictionary_set_data(message, "body", $0.baseAddress, 1) }
        xpc_dictionary_set_string(message, "worker_ref", "spaces.worker.runtime-v1")
        xpc_dictionary_set_string(message, "host_signing_algorithm", "ed25519")
        [UInt8](repeating: 2, count: 32).withUnsafeBytes {
            xpc_dictionary_set_data(message, "host_public_key", $0.baseAddress, 32)
        }
        xpc_dictionary_set_string(message, "provider_state_ref", selector)
        if let marker { xpc_dictionary_set_bool(message, "provider_governed", marker) }
        [UInt8](repeating: 3, count: 20).withUnsafeBytes {
            xpc_dictionary_set_data(message, "codex_cdhash", $0.baseAddress, 20)
        }
        for key in ["device", "inode", "size", "modification_seconds", "modification_nanoseconds"] {
            xpc_dictionary_set_uint64(message, "codex_\(key)", 1)
        }
        return message
    }

    @Test("managed request bytes select only the unchanged managed descriptor")
    func managedSelection() {
        #expect(persistentCodexSelection(managed, false) == 1)
        #expect(persistentCodexSelection(managed, true) == 0)
        #expect(spaces_worker_exact_keys_for_testing(
            request(selector: managed, marker: nil),
            "spaces.worker.start-persistent-codex.v1", true, true))
        #expect(!spaces_worker_exact_keys_for_testing(
            request(selector: managed, marker: true),
            "spaces.worker.start-persistent-codex.v1", true, true))
    }

    @Test("local selector requires the provider-governed request marker")
    func localSelection() {
        #expect(persistentCodexSelection(local, true) == 2)
        #expect(persistentCodexSelection(local, false) == 0)
        #expect(spaces_worker_exact_keys_for_testing(
            request(selector: local, marker: true),
            "spaces.worker.start-persistent-codex.v1", true, true))
        #expect(!spaces_worker_exact_keys_for_testing(
            request(selector: local, marker: nil),
            "spaces.worker.start-persistent-codex.v1", true, true))
    }

    @Test("every other selector is refused")
    func unknownSelection() {
        for selector in ["", "spaces.provider-state.codex.other.v1",
                         "spaces.provider-state.claude-code.local-user.v1"] {
            #expect(persistentCodexSelection(selector, false) == 0)
            #expect(persistentCodexSelection(selector, true) == 0)
        }
    }

    @Test("observer operation selects only the local-user provider-governed descriptor")
    func observerSelection() {
        #expect(codexObserverSelection(
            "spaces.worker.start-codex-app-server-observer.v1", local, true))
        #expect(!codexObserverSelection(
            "spaces.worker.start-codex-app-server-observer.v1", managed, true))
        #expect(!codexObserverSelection(
            "spaces.worker.start-codex-app-server-observer.v1", local, false))
        #expect(!codexObserverSelection("spaces.worker.start-persistent-codex.v1", local, true))
    }
}

#include "CodexCompatibilityDiagnosticRoute.h"

static int32_t spaces_worker_run_diagnostic(
    spaces_worker_generation_t *generation, const char *runtime_executable, int artifact_fd
) {
    if (generation == NULL || runtime_executable == NULL
        || !spaces_codex_diagnostic_validate_artifact_fd(artifact_fd)) {
        if (artifact_fd >= 0) close(artifact_fd);
        return EX_PROTOCOL;
    }
    spaces_codex_executable_report_t report;
    if (!spaces_codex_executable_report(&report)) { close(artifact_fd); return EX_UNAVAILABLE; }
    spaces_codex_sealed_identity_t identity = {
        .cdhash_length = report.cdhash_length, .device = report.device, .inode = report.inode,
        .size = report.size, .modification_seconds = report.modification_seconds,
        .modification_nanoseconds = report.modification_nanoseconds,
    };
    memcpy(identity.cdhash, report.cdhash, sizeof(identity.cdhash));
    spaces_worker_child_t child = spaces_worker_child_empty();
    bool spawned = spaces_worker_spawn(
        &child, 0, runtime_executable, NULL, NULL, NULL, 0, NULL, &identity,
        "--codex-compatibility-diagnostic", true, artifact_fd
    );
    close(artifact_fd);
    if (!spawned) return EX_TEMPFAIL;
    generation->child = child.child;
    generation->input_descriptor = child.input_descriptor;
    generation->output_descriptor = child.output_descriptor;
    generation->control_input_descriptor = child.control_input_descriptor;
    generation->control_output_descriptor = child.control_output_descriptor;
    spaces_worker_terminal_wait_t wait = spaces_worker_wait_for_exit(generation);
    if (!wait.settled || wait.settlement != SPACES_WORKER_SETTLEMENT_ABSENT) {
        if (wait.settlement == SPACES_WORKER_SETTLEMENT_QUARANTINED) {
            spaces_worker_generation_detach_locked(generation);
        }
        return EX_TEMPFAIL;
    }
    spaces_codex_executable_report_t after;
    if (!spaces_codex_executable_report(&after) || !spaces_codex_reports_match(&report, &after)) {
        spaces_worker_generation_detach_locked(generation);
        return EX_TEMPFAIL;
    }
    int64_t now = spaces_worker_monotonic_milliseconds();
    bool empty = now >= 0
        && spaces_worker_read_eof_until(generation->output_descriptor, now + 1000)
        && spaces_worker_read_eof_until(generation->control_output_descriptor, now + 1000);
    spaces_worker_generation_detach_locked(generation);
    return wait.clean_exit && empty ? EX_OK : EX_TEMPFAIL;
}

static bool spaces_worker_diagnostic_write_header(int artifact_fd) {
    static const uint8_t header[] = { 0x53, 0x50, 0x43, 0x44, 0x00, 0x01, 0x00, 0x02 };
    size_t offset = 0;
    while (offset < sizeof(header)) {
        ssize_t written = write(artifact_fd, header + offset, sizeof(header) - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return false;
        offset += (size_t)written;
    }
    return true;
}

typedef struct {
    spaces_worker_generation_t *generation;
    const char *runtime_executable;
} spaces_worker_diagnostic_iteration_context_t;

static spaces_codex_diagnostic_admission_snapshot_t
spaces_worker_diagnostic_admission_snapshot(
    spaces_worker_generation_t *generation, xpc_session_t peer,
    spaces_codex_enrollment_supervisor_t *enrollment
) {
    bool profile_bootstrap_active = spaces_codex_profile_bootstrap_active();
    uint64_t control_generation = atomic_load_explicit(
        &generation->control_generation, memory_order_acquire);
    uintptr_t service_peer = atomic_load_explicit(
        &generation->service_peer, memory_order_acquire);
    spaces_codex_enrollment_activity_t enrollment_activity = {0};
    (void)spaces_codex_enrollment_supervisor_activity(enrollment, &enrollment_activity);
    return (spaces_codex_diagnostic_admission_snapshot_t){
        .stage = generation->stage,
        .generation = generation->generation,
        .live_child = generation->child > 0,
        .unreaped_child = generation->child > 0 && !generation->direct_child_reaped,
        .enrollment_supervisor_busy = spaces_codex_enrollment_supervisor_busy(enrollment),
        .unacknowledged_operation_24 = (atomic_load_explicit(
            &generation->terminal_finishing, memory_order_acquire) && control_generation != 0)
            || enrollment_activity.unacknowledged_operation_24,
        .operation_22_active = generation->stage == SPACES_WORKER_ACTIVE
            && control_generation != 0,
        .cleanup_active = (atomic_load_explicit(
            &generation->terminal_finishing, memory_order_acquire) && generation->child > 0)
            || enrollment_activity.cleanup_active,
        .recovery_teardown_active = false,
        .recovery_teardown_proof_present = generation->recovery_teardown_proof_generation != 0,
        .profile_bootstrap_active = profile_bootstrap_active,
        .operation_19_active = generation->stage == SPACES_WORKER_ACTIVE
            && control_generation == 0 && generation->child > 0,
        .another_diagnostic_active = service_peer != 0 && service_peer != (uintptr_t)peer,
        .quarantine_active = spaces_worker_quarantine_active(),
        .service_lock_held = service_peer != 0 && service_peer != (uintptr_t)peer,
    };
}

static void spaces_worker_diagnostic_restore_reservation(
    spaces_worker_generation_t *generation
) {
    if (generation == NULL || generation->child > 0) {
        if (generation != NULL) spaces_worker_generation_reset(generation);
        return;
    }
    dispatch_semaphore_wait(generation->reset_lock, DISPATCH_TIME_FOREVER);
    spaces_codex_diagnostic_generation_state_t state = {
        .stage = generation->stage,
        .generation = generation->generation,
        .child = generation->child,
        .service_peer = atomic_load_explicit(&generation->service_peer, memory_order_acquire),
        .service_lock_held = true,
    };
    spaces_codex_diagnostic_restore_generation(&state);
    generation->stage = state.stage;
    generation->generation = state.generation;
    atomic_store_explicit(&generation->spawning_generation, 0, memory_order_release);
    atomic_store_explicit(&generation->control_generation, 0, memory_order_release);
    atomic_store_explicit(&generation->control_peer, 0, memory_order_release);
    atomic_store_explicit(&generation->service_peer, state.service_peer, memory_order_release);
    atomic_store_explicit(&generation->terminal_finishing, false, memory_order_release);
    dispatch_semaphore_signal(generation->reset_lock);
}

/*
 * Keep the recovery reservation held until every diagnostic-owned piece of
 * generation state has been cleared.  Releasing the service-wide lock first
 * would let recovery observe a stale child/peer and race the restoration.
 */
static void spaces_worker_diagnostic_finish(
    spaces_worker_generation_t *generation,
    spaces_codex_diagnostic_reservation_t *reservation
) {
    spaces_worker_diagnostic_restore_reservation(generation);
    spaces_codex_diagnostic_restore(reservation);
}

static int32_t spaces_worker_diagnostic_iteration(void *opaque, int artifact_fd) {
    spaces_worker_diagnostic_iteration_context_t *context = opaque;
    return spaces_worker_run_diagnostic(
        context->generation, context->runtime_executable, artifact_fd);
}

static bool spaces_worker_process_diagnostic(
    spaces_worker_generation_t *generation, xpc_session_t peer, xpc_object_t message,
    const char *runtime_executable, spaces_codex_enrollment_supervisor_t *enrollment
) {
    if (!spaces_codex_diagnostic_message_is_exact(message)) return false;
    int artifact_fd = xpc_dictionary_dup_fd(message, "artifact_fd");
    int retained_artifact_fd = artifact_fd >= 0
        ? fcntl(artifact_fd, F_DUPFD_CLOEXEC, 0) : -1;
    spaces_codex_transaction_file_identity_t artifact_identity = {0};
    size_t nonce_length = 0;
    const void *nonce = xpc_dictionary_get_data(
        message, "transaction_nonce", &nonce_length);
    uint64_t compatibility_generation = xpc_dictionary_get_uint64(
        message, "generation");
    spaces_codex_diagnostic_admission_snapshot_t snapshot =
        spaces_worker_diagnostic_admission_snapshot(generation, peer, enrollment);
    spaces_codex_diagnostic_reservation_t reservation = {0};
    bool admissible = artifact_fd >= 0 && retained_artifact_fd >= 0
        && spaces_codex_transaction_identity_from_fd(artifact_fd, &artifact_identity)
        && spaces_codex_diagnostic_reserve(
        message, &snapshot, generation->recovery_teardown_lock, &reservation);
    if (!admissible) {
        if (artifact_fd >= 0) close(artifact_fd);
        if (retained_artifact_fd >= 0) close(retained_artifact_fd);
        return false;
    }
    spaces_codex_transaction_credentials_t credentials = {0};
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    admissible = spaces_codex_transaction_begin_provider(
        &generation->diagnostic_transaction_fence,
        nonce, nonce_length, compatibility_generation, (uintptr_t)peer,
        &artifact_identity);
    if (admissible) {
        credentials = generation->diagnostic_transaction_fence.binding.credentials;
    }
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
    if (!admissible) {
        close(artifact_fd);
        close(retained_artifact_fd);
        spaces_codex_diagnostic_restore(&reservation);
        return false;
    }
    dispatch_semaphore_wait(generation->reset_lock, DISPATCH_TIME_FOREVER);
    snapshot = spaces_worker_diagnostic_admission_snapshot(generation, peer, enrollment);
    admissible = spaces_codex_diagnostic_admit(message, &snapshot);
    if (admissible) generation->stage = SPACES_WORKER_STARTING;
    dispatch_semaphore_signal(generation->reset_lock);
    if (!admissible) {
        close(artifact_fd);
        close(retained_artifact_fd);
        spaces_worker_diagnostic_finish(generation, &reservation);
        spaces_worker_transaction_peer_died(generation, peer);
        return false;
    }
    spaces_worker_diagnostic_iteration_context_t context = {
        .generation = generation, .runtime_executable = runtime_executable,
    };
    if (!spaces_codex_diagnostic_run_two_iterations(
            artifact_fd, spaces_worker_diagnostic_iteration,
            spaces_worker_diagnostic_write_header, &context)) {
        spaces_worker_diagnostic_finish(generation, &reservation);
        close(retained_artifact_fd);
        spaces_worker_transaction_peer_died(generation, peer);
        return false;
    }
    // This is the intentional race boundary: release the provider-process reservation first,
    // while the transaction fence still rejects recovery and every other conflicting route.
    spaces_worker_diagnostic_finish(generation, &reservation);
    spaces_codex_transaction_file_identity_t settled_artifact_identity = {0};
    bool artifact_settled = spaces_codex_transaction_identity_from_fd(
        retained_artifact_fd, &settled_artifact_identity);
    close(retained_artifact_fd);
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    bool transitioned = spaces_codex_transaction_provider_settled(
        &generation->diagnostic_transaction_fence, &credentials,
        &settled_artifact_identity, artifact_settled);
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
    if (!transitioned) return false;
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) {
        spaces_worker_transaction_peer_died(generation, peer);
        return false;
    }
    xpc_dictionary_set_string(reply, "status", "ok");
    xpc_dictionary_set_string(reply, "operation",
        SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE);
    xpc_dictionary_set_data(reply, "transaction_nonce",
        credentials.nonce, sizeof(credentials.nonce));
    xpc_dictionary_set_uint64(reply, "generation", credentials.generation);
    xpc_dictionary_set_data(reply, "transaction_token",
        credentials.token, sizeof(credentials.token));
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) spaces_worker_transaction_peer_died(generation, peer);
    return error == NULL;
}

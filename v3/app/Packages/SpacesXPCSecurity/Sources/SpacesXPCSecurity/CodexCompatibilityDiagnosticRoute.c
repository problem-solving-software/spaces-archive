#include "CodexCompatibilityDiagnosticRoute.h"
#include "CodexCompatibilityDiagnostic.h"
#include "CodexCompatibilityClassifierRoute.h"

#include <fcntl.h>
#include <string.h>
#include <unistd.h>

bool spaces_codex_diagnostic_run_two_iterations(
    int artifact_fd, spaces_codex_diagnostic_iteration_fn iteration,
    spaces_codex_diagnostic_header_fn write_header, void *context
) {
    if (artifact_fd < 0 || iteration == NULL || write_header == NULL || !write_header(artifact_fd)) {
        if (artifact_fd >= 0) close(artifact_fd);
        return false;
    }
    int32_t result = 0;
    for (int run = 0; run < 2 && result == 0; run += 1) {
        int iteration_fd = fcntl(artifact_fd, F_DUPFD_CLOEXEC, 0);
        if (iteration_fd < 0) { result = -1; break; }
        result = iteration(context, iteration_fd);
    }
    close(artifact_fd);
    return result == 0;
}

static const char *const diagnostic_operation =
    "spaces.worker.codex-compatibility-diagnostic.v1";

bool spaces_codex_transaction_acquire_recovery_if_idle(
    spaces_codex_transaction_fence_t *fence,
    dispatch_semaphore_t transaction_lock,
    dispatch_semaphore_t recovery_teardown_lock
) {
    if (fence == NULL || transaction_lock == NULL || recovery_teardown_lock == NULL) {
        return false;
    }
    dispatch_semaphore_wait(recovery_teardown_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(transaction_lock, DISPATCH_TIME_FOREVER);
    bool idle = fence->state == SPACES_CODEX_TRANSACTION_IDLE;
    dispatch_semaphore_signal(transaction_lock);
    if (!idle) dispatch_semaphore_signal(recovery_teardown_lock);
    return idle;
}

void spaces_codex_diagnostic_client_build_message(
    xpc_object_t message, int artifact_fd,
    const void *nonce, size_t nonce_length, uint64_t generation
) {
    if (message == NULL || nonce == NULL
        || nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || generation == 0) return;
    xpc_dictionary_set_string(message, "operation", diagnostic_operation);
    xpc_dictionary_set_fd(message, "artifact_fd", artifact_fd);
    xpc_dictionary_set_data(message, "transaction_nonce", nonce, nonce_length);
    xpc_dictionary_set_uint64(message, "generation", generation);
}

bool spaces_codex_diagnostic_message_is_exact(xpc_object_t message) {
    if (message == NULL || xpc_get_type(message) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "operation") == 0) {
            valid = value != NULL && xpc_get_type(value) == XPC_TYPE_STRING;
        } else if (strcmp(key, "artifact_fd") == 0) {
            valid = value != NULL && xpc_get_type(value) == XPC_TYPE_FD;
        } else if (strcmp(key, "transaction_nonce") == 0) {
            valid = value != NULL && xpc_get_type(value) == XPC_TYPE_DATA;
        } else if (strcmp(key, "generation") == 0) {
            valid = value != NULL && xpc_get_type(value) == XPC_TYPE_UINT64;
        } else {
            valid = false;
        }
        return valid;
    });
    const char *operation = xpc_dictionary_get_string(message, "operation");
    size_t nonce_length = 0;
    const void *nonce = xpc_dictionary_get_data(
        message, "transaction_nonce", &nonce_length);
    return valid && count == 4 && operation != NULL
        && strcmp(operation, diagnostic_operation) == 0
        && nonce != NULL && nonce_length == SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        && xpc_dictionary_get_uint64(message, "generation") != 0;
}

bool spaces_codex_diagnostic_admit(
    xpc_object_t message, const spaces_codex_diagnostic_admission_snapshot_t *snapshot
) {
    if (!spaces_codex_diagnostic_message_is_exact(message) || snapshot == NULL
        || snapshot->stage != 0 || snapshot->generation != 0
        || snapshot->live_child || snapshot->unreaped_child
        || snapshot->enrollment_supervisor_busy
        || snapshot->unacknowledged_operation_24
        || snapshot->operation_22_active || snapshot->cleanup_active
        || snapshot->recovery_teardown_active || snapshot->profile_bootstrap_active
        || snapshot->operation_19_active || snapshot->another_diagnostic_active
        || snapshot->quarantine_active || snapshot->service_lock_held) return false;
    int descriptor = xpc_dictionary_dup_fd(message, "artifact_fd");
    if (descriptor < 0) return false;
    bool valid = spaces_codex_diagnostic_validate_artifact_fd(descriptor);
    close(descriptor);
    return valid;
}

bool spaces_codex_diagnostic_reserve(
    xpc_object_t message, const spaces_codex_diagnostic_admission_snapshot_t *snapshot,
    dispatch_semaphore_t recovery_teardown_lock,
    spaces_codex_diagnostic_reservation_t *reservation
) {
    if (reservation == NULL || reservation->reserved
        || recovery_teardown_lock == NULL
        || !spaces_codex_diagnostic_admit(message, snapshot)) return false;
    if (dispatch_semaphore_wait(recovery_teardown_lock, DISPATCH_TIME_NOW) != 0) return false;
    reservation->reserved = true;
    reservation->service_lock_held = true;
    reservation->recovery_teardown_lock = recovery_teardown_lock;
    reservation->recovery_lock_held = true;
    return true;
}

void spaces_codex_diagnostic_restore(spaces_codex_diagnostic_reservation_t *reservation) {
    if (reservation == NULL) return;
    if (reservation->recovery_lock_held && reservation->recovery_teardown_lock != NULL) {
        dispatch_semaphore_signal(reservation->recovery_teardown_lock);
    }
    reservation->recovery_lock_held = false;
    reservation->recovery_teardown_lock = NULL;
    reservation->service_lock_held = false;
    reservation->reserved = false;
}

void spaces_codex_diagnostic_restore_generation(
    spaces_codex_diagnostic_generation_state_t *state
) {
    if (state == NULL) return;
    state->stage = 0;
    state->generation = 0;
    state->child = 0;
    state->service_peer = 0;
    state->service_lock_held = false;
}

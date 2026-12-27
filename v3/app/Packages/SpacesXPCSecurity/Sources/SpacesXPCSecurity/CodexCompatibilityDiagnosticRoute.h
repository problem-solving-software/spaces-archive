#ifndef SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE_H
#define SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE_H

#include <stdbool.h>
#include <stdint.h>
#include <dispatch/dispatch.h>
#include <xpc/xpc.h>
#include "CodexCompatibilityClassifierRoute.h"

/// Shared admission seam used by both the production broker and executable route tests.
bool spaces_codex_diagnostic_message_is_exact(xpc_object_t message);
void spaces_codex_diagnostic_client_build_message(
    xpc_object_t message, int artifact_fd,
    const void *nonce, size_t nonce_length, uint64_t generation);
typedef int32_t (*spaces_codex_diagnostic_iteration_fn)(void *context, int artifact_fd);
typedef bool (*spaces_codex_diagnostic_header_fn)(int artifact_fd);
typedef struct {
    int stage;
    uint64_t generation;
    bool live_child;
    bool unreaped_child;
    bool enrollment_supervisor_busy;
    bool unacknowledged_operation_24;
    bool operation_22_active;
    bool cleanup_active;
    bool recovery_teardown_active;
    bool recovery_teardown_proof_present;
    bool profile_bootstrap_active;
    bool operation_19_active;
    bool another_diagnostic_active;
    bool quarantine_active;
    bool service_lock_held;
} spaces_codex_diagnostic_admission_snapshot_t;
typedef struct {
    bool reserved;
    bool service_lock_held;
    dispatch_semaphore_t recovery_teardown_lock;
    bool recovery_lock_held;
} spaces_codex_diagnostic_reservation_t;
typedef struct {
    int stage;
    uint64_t generation;
    int child;
    uintptr_t service_peer;
    bool service_lock_held;
} spaces_codex_diagnostic_generation_state_t;
bool spaces_codex_diagnostic_admit(
    xpc_object_t message, const spaces_codex_diagnostic_admission_snapshot_t *snapshot
);
bool spaces_codex_diagnostic_reserve(
    xpc_object_t message, const spaces_codex_diagnostic_admission_snapshot_t *snapshot,
    dispatch_semaphore_t recovery_teardown_lock,
    spaces_codex_diagnostic_reservation_t *reservation
);
void spaces_codex_diagnostic_restore(spaces_codex_diagnostic_reservation_t *reservation);
void spaces_codex_diagnostic_restore_generation(
    spaces_codex_diagnostic_generation_state_t *state
);
bool spaces_codex_diagnostic_run_two_iterations(
    int artifact_fd, spaces_codex_diagnostic_iteration_fn iteration,
    spaces_codex_diagnostic_header_fn write_header, void *context
);
// Acquires the recovery reservation, then rechecks the transaction fence under its own lock.
// Success leaves the recovery reservation held; rejection releases it before returning.
bool spaces_codex_transaction_acquire_recovery_if_idle(
    spaces_codex_transaction_fence_t *fence,
    dispatch_semaphore_t transaction_lock,
    dispatch_semaphore_t recovery_teardown_lock
);

#endif

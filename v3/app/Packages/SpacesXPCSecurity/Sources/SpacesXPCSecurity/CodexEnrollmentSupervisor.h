#ifndef SPACES_CODEX_ENROLLMENT_SUPERVISOR_H
#define SPACES_CODEX_ENROLLMENT_SUPERVISOR_H

#include "SpacesXPCSecurity.h"
#include <stdbool.h>
#include <stdint.h>
#include <xpc/xpc.h>

typedef struct {
    uint64_t generation;
    pid_t child;
    int input_descriptor, output_descriptor;
    int control_input_descriptor, control_output_descriptor;
} spaces_codex_enrollment_child_t;

typedef bool (*spaces_codex_enrollment_spawn_t)(
    void *context, uint64_t generation, const char *mode,
    const spaces_codex_sealed_identity_t *identity,
    spaces_codex_enrollment_child_t *child
);
typedef bool (*spaces_codex_enrollment_reap_t)(
    void *context, spaces_codex_enrollment_child_t *child
);

typedef struct spaces_codex_enrollment_supervisor spaces_codex_enrollment_supervisor_t;
spaces_codex_enrollment_supervisor_t *spaces_codex_enrollment_supervisor_create(
    spaces_codex_enrollment_spawn_t spawn,
    spaces_codex_enrollment_reap_t reap,
    void *context
);
void spaces_codex_enrollment_supervisor_destroy(spaces_codex_enrollment_supervisor_t *value);
void spaces_codex_enrollment_supervisor_record_preflight(
    spaces_codex_enrollment_supervisor_t *value,
    const spaces_codex_preflight_evidence_t *evidence
);
void spaces_codex_enrollment_supervisor_record_claude_preflight(
    spaces_codex_enrollment_supervisor_t *value,
    const spaces_claude_code_preflight_evidence_t *evidence
);
bool spaces_codex_enrollment_supervisor_busy(spaces_codex_enrollment_supervisor_t *value);
typedef struct {
    bool operation_20_active;
    bool operation_22_active;
    bool account_probe_active;
    bool unacknowledged_operation_24;
    bool cleanup_active;
} spaces_codex_enrollment_activity_t;
bool spaces_codex_enrollment_supervisor_activity(
    spaces_codex_enrollment_supervisor_t *value,
    spaces_codex_enrollment_activity_t *activity
);
void spaces_codex_enrollment_supervisor_disconnect(
    spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer
);
bool spaces_codex_enrollment_supervisor_handles(const char *operation);
void spaces_codex_enrollment_supervisor_handle(
    spaces_codex_enrollment_supervisor_t *value,
    xpc_session_t peer, xpc_object_t message, const char *operation,
    bool ordinary_generation_idle
);

#endif

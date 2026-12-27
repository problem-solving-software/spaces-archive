#ifndef SPACES_HARNESS_ACCOUNT_PROBE_SUPERVISOR_H
#define SPACES_HARNESS_ACCOUNT_PROBE_SUPERVISOR_H
#include "CodexEnrollmentSupervisor.h"

// Closed operations 22 (Codex) and 29 (Claude); both use the existing generation owner.
bool spaces_harness_account_probe_execute(
    spaces_codex_enrollment_supervisor_t *value, uintptr_t peer, uint8_t operation,
    const void *body, size_t length, bool ordinary_idle, void **reply, size_t *reply_length
);
#endif

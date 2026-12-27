#ifndef SPACES_HARNESS_ENROLLMENT_BEGIN_H
#define SPACES_HARNESS_ENROLLMENT_BEGIN_H
#include "CodexEnrollmentSupervisor.h"
// Caller cancels/disconnects the peer on failure; no unsuccessful reply transfers custody.
bool spaces_harness_enrollment_begin_execute(
    spaces_codex_enrollment_supervisor_t *value, uintptr_t peer, uint8_t operation,
    const void *body, size_t length, bool ordinary_idle, void **reply_out, size_t *length_out);
#endif

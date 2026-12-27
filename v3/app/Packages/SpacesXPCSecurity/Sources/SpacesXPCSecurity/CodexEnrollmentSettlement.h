#ifndef SPACES_CODEX_ENROLLMENT_SETTLEMENT_H
#define SPACES_CODEX_ENROLLMENT_SETTLEMENT_H

#include "CodexEnrollmentSupervisor.h"
#include <dispatch/dispatch.h>

typedef enum {
    SPACES_ENROLLMENT_SETTLEMENT_NONE,
    SPACES_ENROLLMENT_SETTLEMENT_OWNER,
    SPACES_ENROLLMENT_SETTLEMENT_JOIN,
} spaces_enrollment_settlement_claim_t;

typedef struct {
    bool claimed, complete, reaped;
    uint64_t generation, epoch;
    spaces_codex_enrollment_child_t child;
    dispatch_semaphore_t completed;
} spaces_codex_enrollment_settlement_t;

void spaces_codex_enrollment_settlement_init(spaces_codex_enrollment_settlement_t *value);
void spaces_codex_enrollment_settlement_reset(spaces_codex_enrollment_settlement_t *value);
spaces_enrollment_settlement_claim_t spaces_codex_enrollment_settlement_claim(
    spaces_codex_enrollment_settlement_t *value, uint64_t generation,
    spaces_codex_enrollment_child_t *owned
);
void spaces_codex_enrollment_settlement_finish(
    spaces_codex_enrollment_settlement_t *value,
    const spaces_codex_enrollment_child_t *child, bool reaped
);
bool spaces_codex_enrollment_settlement_join(
    spaces_codex_enrollment_settlement_t *value, int64_t timeout_nanoseconds
);

#endif

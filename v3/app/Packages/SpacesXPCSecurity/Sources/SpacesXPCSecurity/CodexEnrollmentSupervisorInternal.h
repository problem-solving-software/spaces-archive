#ifndef SPACES_CODEX_ENROLLMENT_SUPERVISOR_INTERNAL_H
#define SPACES_CODEX_ENROLLMENT_SUPERVISOR_INTERNAL_H
#include "CodexEnrollmentBroker.h"
#include "CodexEnrollmentSettlement.h"

struct spaces_codex_enrollment_supervisor {
    spaces_codex_enrollment_spawn_t spawn; spaces_codex_enrollment_reap_t reap; void *context;
    dispatch_semaphore_t lock,control_lock,spawn_settled,cancel_settled;
    bool preflight_ready; spaces_codex_sealed_identity_t identity; uint8_t seal_sha256[32];
    bool claude_preflight_ready; spaces_codex_sealed_identity_t claude_identity; uint8_t claude_seal_sha256[32];
    bool probe_inflight;
    uint64_t starting_generation,orphan_generation; spaces_codex_enrollment_child_t child;
    uint64_t generation; char authentication_ref[129]; uintptr_t peer;
    void *terminal; size_t terminal_length;
    uint64_t tombstone_generation; char tombstone_ref[129];
    void *tombstone; size_t tombstone_length; void *cancel_receipt; size_t cancel_receipt_length;
    bool custody_fenced,cancelling; uint8_t active_operation; spaces_codex_enrollment_settlement_t settlement;
#if DEBUG
    bool test_reap_result; uint32_t test_reap_calls;
#endif
};

bool spaces_codex_enrollment_settle_internal(spaces_codex_enrollment_supervisor_t *,uint64_t);
bool spaces_codex_enrollment_cancel_internal(
    spaces_codex_enrollment_supervisor_t *,const void *,size_t,void **,size_t *
);
bool spaces_codex_enrollment_copy_terminal_internal(
    spaces_codex_enrollment_supervisor_t *,const spaces_codex_enrollment_fields_t *,void **,size_t *
);
#endif

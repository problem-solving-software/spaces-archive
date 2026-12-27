#include "CodexEnrollmentSupervisor.h"
#include "CodexEnrollmentSupervisorInternal.h"
#include <CommonCrypto/CommonDigest.h>
#include <dispatch/dispatch.h>
#include <string.h>

static void claude_identity_digest(const spaces_codex_sealed_identity_t *identity, uint8_t digest[32]) {
    uint8_t bytes[60];
    memcpy(bytes, identity->cdhash, 20);
    uint64_t values[5] = { identity->device, identity->inode, identity->size,
        identity->modification_seconds, identity->modification_nanoseconds };
    for (size_t item = 0; item < 5; item++)
        for (size_t byte = 0; byte < 8; byte++)
            bytes[20 + item * 8 + byte] = (uint8_t)(values[item] >> (56 - byte * 8));
    CC_SHA256(bytes, sizeof(bytes), digest);
}

void spaces_codex_enrollment_supervisor_record_claude_preflight(
    spaces_codex_enrollment_supervisor_t *value,
    const spaces_claude_code_preflight_evidence_t *evidence
) {
    if (value == NULL) return;
    dispatch_semaphore_wait(value->lock, DISPATCH_TIME_FOREVER);
    value->claude_preflight_ready = false;
    memset(&value->claude_identity, 0, sizeof(value->claude_identity));
    memset(value->claude_seal_sha256, 0, sizeof(value->claude_seal_sha256));
    if (evidence != NULL && evidence->report.cdhash_length == 20
        && evidence->report.modification_nanoseconds < 1000000000ULL) {
        memcpy(value->claude_identity.cdhash, evidence->report.cdhash, 20);
        value->claude_identity.cdhash_length = 20;
        value->claude_identity.device = evidence->report.device;
        value->claude_identity.inode = evidence->report.inode;
        value->claude_identity.size = evidence->report.size;
        value->claude_identity.modification_seconds = evidence->report.modification_seconds;
        value->claude_identity.modification_nanoseconds = evidence->report.modification_nanoseconds;
        claude_identity_digest(&value->claude_identity, value->claude_seal_sha256);
        value->claude_preflight_ready = true;
    }
    dispatch_semaphore_signal(value->lock);
}

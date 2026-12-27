#include "CodexEnrollmentSettlement.h"

#include <string.h>

static spaces_codex_enrollment_child_t empty_child(void) {
    return (spaces_codex_enrollment_child_t){
        .input_descriptor=-1,.output_descriptor=-1,
        .control_input_descriptor=-1,.control_output_descriptor=-1
    };
}

void spaces_codex_enrollment_settlement_init(spaces_codex_enrollment_settlement_t *value) {
    memset(value,0,sizeof(*value)); value->child=empty_child();
    value->completed=dispatch_semaphore_create(0);
}
void spaces_codex_enrollment_settlement_reset(spaces_codex_enrollment_settlement_t *value) {
    while (dispatch_semaphore_wait(value->completed,DISPATCH_TIME_NOW)==0) {}
    dispatch_semaphore_t completed=value->completed;
    uint64_t next=value->epoch+1; memset(value,0,sizeof(*value));
    value->epoch=next; value->child=empty_child();
    value->completed=completed;
}
spaces_enrollment_settlement_claim_t spaces_codex_enrollment_settlement_claim(
    spaces_codex_enrollment_settlement_t *value, uint64_t generation,
    spaces_codex_enrollment_child_t *owned
) {
    if (value->claimed) {
        if (value->generation!=generation) return SPACES_ENROLLMENT_SETTLEMENT_NONE;
        if (value->complete && !value->reaped) {
            while (dispatch_semaphore_wait(value->completed,DISPATCH_TIME_NOW)==0) {}
            value->complete=false; return SPACES_ENROLLMENT_SETTLEMENT_OWNER;
        }
        return SPACES_ENROLLMENT_SETTLEMENT_JOIN;
    }
    if (!generation || !owned || owned->child<=0) return SPACES_ENROLLMENT_SETTLEMENT_NONE;
    value->claimed=true; value->generation=generation; value->child=*owned;
    *owned=empty_child(); return SPACES_ENROLLMENT_SETTLEMENT_OWNER;
}
void spaces_codex_enrollment_settlement_finish(
    spaces_codex_enrollment_settlement_t *value,
    const spaces_codex_enrollment_child_t *child, bool reaped
) {
    if (child) value->child=*child;
    value->reaped=reaped; value->complete=true; dispatch_semaphore_signal(value->completed);
}
bool spaces_codex_enrollment_settlement_join(
    spaces_codex_enrollment_settlement_t *value, int64_t timeout_nanoseconds
) {
    if (!value->claimed) return false;
    if (!value->complete && dispatch_semaphore_wait(value->completed,
        dispatch_time(DISPATCH_TIME_NOW,timeout_nanoseconds))!=0) return false;
    if (value->complete) dispatch_semaphore_signal(value->completed);
    return value->complete && value->reaped;
}

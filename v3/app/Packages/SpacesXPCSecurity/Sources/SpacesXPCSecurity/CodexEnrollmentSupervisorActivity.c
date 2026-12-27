#include "CodexEnrollmentSupervisor.h"
#include "CodexEnrollmentSupervisorInternal.h"

bool spaces_codex_enrollment_supervisor_activity(
    spaces_codex_enrollment_supervisor_t *value,
    spaces_codex_enrollment_activity_t *activity
) {
    if (!value || !activity) return false;
    dispatch_semaphore_wait(value->lock, DISPATCH_TIME_FOREVER);
    activity->operation_20_active = value->active_operation == 20;
    activity->operation_22_active = value->active_operation == 22;
    activity->account_probe_active = value->probe_inflight;
    activity->unacknowledged_operation_24 = value->active_operation == 24
        || value->terminal != NULL;
    activity->cleanup_active = value->active_operation == 21
        || value->custody_fenced || value->cancelling
        || (value->settlement.claimed && (!value->settlement.complete || !value->settlement.reaped));
    dispatch_semaphore_signal(value->lock);
    return true;
}

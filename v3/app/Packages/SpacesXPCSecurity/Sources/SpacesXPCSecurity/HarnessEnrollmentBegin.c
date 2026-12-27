#include "HarnessEnrollmentBegin.h"
#include "CodexEnrollmentSupervisorInternal.h"
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void close_main_descriptors(spaces_codex_enrollment_supervisor_t *value, uint64_t generation) {
    int input=-1, output=-1;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    if (value->generation==generation || value->starting_generation==generation) {
        input=value->child.input_descriptor; output=value->child.output_descriptor;
        value->child.input_descriptor=-1; value->child.output_descriptor=-1;
    }
    dispatch_semaphore_signal(value->lock);
    if (input>=0) close(input);
    if (output>=0 && output!=input) close(output);
}
static bool child_has_descriptors(const spaces_codex_enrollment_child_t *child) {
    return child && (child->input_descriptor>=0 || child->output_descriptor>=0
        || child->control_input_descriptor>=0 || child->control_output_descriptor>=0);
}

bool spaces_harness_enrollment_begin_execute(
    spaces_codex_enrollment_supervisor_t *value, uintptr_t peer, uint8_t operation,
    const void *body, size_t length, bool ordinary_idle, void **reply_out, size_t *length_out
) {
    if (!reply_out || !length_out) return false;
    *reply_out=NULL; *length_out=0;
    spaces_codex_enrollment_fields_t fields;
    if (!value || !peer || !ordinary_idle || (operation!=20 && operation!=28)
        || !spaces_codex_enrollment_parse_request(operation,body,length,&fields)) return false;
    bool claude=operation==28;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool ready=claude?value->claude_preflight_ready:value->preflight_ready;
    const uint8_t *seal=claude?value->claude_seal_sha256:value->seal_sha256;
    bool admitted=ready && !value->starting_generation && !value->generation
        && value->child.child<=0 && !value->custody_fenced && !value->cancelling && !value->probe_inflight
        && (!value->settlement.claimed || value->settlement.reaped)
        && !memcmp(fields.seal_sha256,seal,32);
    spaces_codex_sealed_identity_t identity=claude?value->claude_identity:value->identity;
    if (admitted) {
        value->starting_generation=fields.generation; value->peer=peer;
        if (value->settlement.complete) spaces_codex_enrollment_settlement_reset(&value->settlement);
        while (dispatch_semaphore_wait(value->spawn_settled,DISPATCH_TIME_NOW)==0) {}
    }
    dispatch_semaphore_signal(value->lock);
    if (!admitted) return false;
    spaces_codex_enrollment_child_t child={fields.generation,0,-1,-1,-1,-1};
    bool spawned=value->spawn(value->context,fields.generation,
        claude?"--claude-code-enrollment":"--codex-enrollment",&identity,&child);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    // A failing callback may still return a child; retain it for exact settlement.
    if (child.child>0) value->child=child;
    bool still=spawned && child.child>0 && value->starting_generation==fields.generation
        && value->peer==peer && !value->cancelling;
    if (still) { value->starting_generation=0; value->generation=fields.generation; }
    // Duplicate under custody lock, before cancellation can close/reuse descriptor numbers.
    int input=still?dup(value->child.input_descriptor):-1;
    int output=still?dup(value->child.output_descriptor):-1;
    dispatch_semaphore_signal(value->lock);
    if (!still) {
        // Settlement claims only live PIDs. A failed spawn may still have opened pipes;
        // return those directly to the reaper so descriptor ownership is never lost.
        bool absent=child.child<=0
            ? (!child_has_descriptors(&child) || value->reap(value->context,&child))
            : spaces_codex_enrollment_settle_internal(value,fields.generation);
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        if (value->starting_generation==fields.generation || value->generation==fields.generation) {
            value->starting_generation=0;
            if (absent) {
                value->orphan_generation=fields.generation; value->generation=0;
                value->peer=0; value->authentication_ref[0]=0;
                value->cancelling=false; value->custody_fenced=false;
            } else {
                value->generation=fields.generation; value->custody_fenced=true;
            }
        }
        dispatch_semaphore_signal(value->lock);
        dispatch_semaphore_signal(value->spawn_settled);
        return false;
    }
    dispatch_semaphore_signal(value->spawn_settled);
    bool wrote=input>=0 && output>=0 && spaces_codex_enrollment_write_inner(input,operation,body,length);
    if (input>=0) close(input);
    // The original input must close too: the Worker validates EOF before responding.
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    int original_input=-1;
    if (value->generation==fields.generation) {
        original_input=value->child.input_descriptor; value->child.input_descriptor=-1;
        // Although the runtime adapter supplies distinct pipe ends, keep cleanup safe for
        // a defensive callback that aliases the two descriptors.
        if (original_input>=0 && original_input==value->child.output_descriptor)
            value->child.output_descriptor=-1;
    }
    dispatch_semaphore_signal(value->lock);
    if (original_input>=0) close(original_input);
    size_t reply_length=0;
    void *reply=wrote?spaces_codex_enrollment_read_inner_main(output,operation,&reply_length):NULL;
    if (output>=0) close(output);
    close_main_descriptors(value,fields.generation);
    spaces_codex_enrollment_fields_t response; bool terminal=false,reaped=false;
    if (!reply || !spaces_codex_enrollment_parse_response(operation,reply,reply_length,&response,&terminal,&reaped)) {
        free(reply); return false;
    }
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    still=value->generation==fields.generation && value->peer==peer
        && !value->cancelling && !value->custody_fenced && value->child.child>0;
    if (still) strcpy(value->authentication_ref,response.authentication_ref);
    dispatch_semaphore_signal(value->lock);
    if (!still) { free(reply); return false; }
    *reply_out=reply; *length_out=reply_length;
    return true;
}

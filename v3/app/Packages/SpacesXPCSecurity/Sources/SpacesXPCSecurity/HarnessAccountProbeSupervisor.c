#include "HarnessAccountProbeSupervisor.h"
#include "CodexEnrollmentSupervisorInternal.h"
#include "ClaudeCodeAccountProbeBroker.h"
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

bool spaces_harness_account_probe_execute(
    spaces_codex_enrollment_supervisor_t *value, uintptr_t peer, uint8_t operation,
    const void *body, size_t length, bool ordinary_idle, void **reply_out, size_t *length_out
) {
    if (!reply_out || !length_out) return false;
    *reply_out=NULL; *length_out=0;
    spaces_codex_enrollment_fields_t fields;
    bool claude=operation==29;
    if (!value || !peer || !ordinary_idle || (operation!=22 && !claude)
        || !(claude ? spaces_claude_account_probe_parse_request(body,length,&fields)
             : spaces_codex_enrollment_parse_request(22,body,length,&fields))) return false;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool ready=claude?value->claude_preflight_ready:value->preflight_ready;
    const uint8_t *seal=claude?value->claude_seal_sha256:value->seal_sha256;
    bool admitted=ready && !value->probe_inflight && !value->starting_generation
        && !value->generation && value->child.child<=0 && !value->custody_fenced
        && !value->cancelling && (!value->settlement.claimed || value->settlement.reaped)
        && !memcmp(fields.seal_sha256,seal,32);
    spaces_codex_sealed_identity_t identity=claude?value->claude_identity:value->identity;
    if (admitted) {
        value->probe_inflight=true; value->starting_generation=fields.generation;
        value->peer=peer;
        if (value->settlement.complete) spaces_codex_enrollment_settlement_reset(&value->settlement);
    }
    dispatch_semaphore_signal(value->lock);
    if (!admitted) return false;

    spaces_codex_enrollment_child_t child={fields.generation,0,-1,-1,-1,-1};
    /* The lane the request named, not a default: the local-user source has its own one-shot
     * Worker mode so a managed lane can never read the local account or the reverse. */
    const char *mode=claude
        ?(fields.local_account_source?"--claude-code-local-account-probe":"--claude-code-account-probe")
        :"--codex-account-probe";
    bool spawned=value->spawn(value->context,fields.generation,mode,&identity,&child);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    // Publish even a partially spawned child so a failing callback cannot lose custody.
    if (child.child>0) value->child=child;
    bool cancelled=value->cancelling || value->peer!=peer;
    // Duplicate while holding the custody lock: disconnect may otherwise close/reuse these fds.
    int input=spawned&&child.child>0&&!cancelled?dup(value->child.input_descriptor):-1;
    int output=spawned&&child.child>0&&!cancelled?dup(value->child.output_descriptor):-1;
    dispatch_semaphore_signal(value->lock);

    void *reply=NULL; size_t reply_length=0; bool parsed=false;
    if (input>=0 && output>=0 && (claude
        ? spaces_claude_account_probe_write_inner(input,body,length)
        : spaces_codex_enrollment_write_inner(input,22,body,length))) {
        close(input); input=-1;
        // The one-shot Worker validates request EOF before probing. Closing just the
        // route duplicate leaves its original writer alive and deadlocks that validation.
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        int original_input=-1;
        if (value->starting_generation==fields.generation) {
            original_input=value->child.input_descriptor;
            value->child.input_descriptor=-1;
        }
        dispatch_semaphore_signal(value->lock);
        if (original_input>=0) close(original_input);
        bool protocol_failure=false;
        reply=spaces_codex_enrollment_read_inner_deadline(
            output,operation,&reply_length,claude?15000:5000,&protocol_failure);
        spaces_codex_enrollment_fields_t response; bool terminal=false,reaped=false;
        parsed=reply && (claude
            ? spaces_claude_account_probe_parse_response(reply,reply_length,&response)
            : spaces_codex_enrollment_parse_response(22,reply,reply_length,&response,&terminal,&reaped));
    }
    if (input>=0) close(input);
    if (output>=0) close(output);
    bool reaped=child.child<=0 || spaces_codex_enrollment_settle_internal(value,fields.generation);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool cancelled_at_finish=value->cancelling || value->peer!=peer;
    bool valid=spawned && parsed && reaped && !cancelled_at_finish
        && value->starting_generation==fields.generation;
    if (value->starting_generation==fields.generation) {
        if (reaped) {
            value->starting_generation=0; value->peer=0;
            value->cancelling=false; value->custody_fenced=false;
        } else value->custody_fenced=true;
    }
    value->probe_inflight=false;
    dispatch_semaphore_signal(value->lock);
    if (!valid) { free(reply); return false; }
    *reply_out=reply; *length_out=reply_length; return true;
}

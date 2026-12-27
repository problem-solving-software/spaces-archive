#include "CodexEnrollmentSupervisor.h"
#include "CodexEnrollmentBroker.h"
#include "CodexEnrollmentResponses.h"
#include "CodexEnrollmentSettlement.h"
#include "CodexEnrollmentSupervisorInternal.h"
#include "HarnessAccountProbeSupervisor.h"
#include "HarnessEnrollmentBegin.h"

#include <CommonCrypto/CommonDigest.h>
#include <dispatch/dispatch.h>
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>

static const char *begin_op = "spaces.worker.codex-enrollment.begin.v1";
static const char *claude_begin_op = "spaces.worker.claude-code-enrollment.begin.v1";
static const char *cancel_op = "spaces.worker.codex-enrollment.cancel.v1";
static const char *probe_op = "spaces.worker.codex-account-probe.v1";
static const char *claude_probe_op = "spaces.worker.claude-code-account-probe.v1";
static const char *poll_op = "spaces.worker.codex-enrollment.poll.v1";

static spaces_codex_enrollment_child_t empty_child(void);

bool spaces_codex_enrollment_settle_internal(
    spaces_codex_enrollment_supervisor_t *value, uint64_t generation
) {
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    spaces_enrollment_settlement_claim_t claim=spaces_codex_enrollment_settlement_claim(
        &value->settlement,generation,&value->child);
    spaces_codex_enrollment_child_t child=value->settlement.child;
    dispatch_semaphore_signal(value->lock);
    if (claim==SPACES_ENROLLMENT_SETTLEMENT_JOIN)
        return spaces_codex_enrollment_settlement_join(
            &value->settlement,2*NSEC_PER_SEC);
    if (claim!=SPACES_ENROLLMENT_SETTLEMENT_OWNER) return child.child<=0;
    bool reaped=value->reap(value->context,&child);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    spaces_codex_enrollment_settlement_finish(&value->settlement,&child,reaped);
    dispatch_semaphore_signal(value->lock); return reaped;
}
static bool finish_owned_settlement(
    spaces_codex_enrollment_supervisor_t *value, spaces_codex_enrollment_child_t *child
) {
    bool reaped=value->reap(value->context,child);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    spaces_codex_enrollment_settlement_finish(&value->settlement,child,reaped);
    dispatch_semaphore_signal(value->lock); return reaped;
}

static void release_reaped_protocol_failure(
    spaces_codex_enrollment_supervisor_t *value, uint64_t generation
) {
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    if (value->generation==generation || value->starting_generation==generation) {
        value->child=empty_child(); value->generation=0; value->starting_generation=0;
        value->authentication_ref[0]=0; value->peer=0;
        value->custody_fenced=false; value->cancelling=false;
    }
    dispatch_semaphore_signal(value->lock);
}

static spaces_codex_enrollment_child_t empty_child(void) {
    return (spaces_codex_enrollment_child_t){.generation=0,.child=0,.input_descriptor=-1,.output_descriptor=-1,
        .control_input_descriptor=-1,.control_output_descriptor=-1};
}
static bool exact_keys(xpc_object_t message) {
    __block size_t count = 0; __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t object) {
        (void)object; count++;
        if (strcmp(key, "operation") && strcmp(key, "body")) valid = false;
        return valid;
    });
    return valid && count == 2;
}
static void send_reply(xpc_session_t peer, xpc_object_t request, const char *operation,
                       const void *body, size_t length) {
    xpc_object_t reply = xpc_dictionary_create_reply(request);
    if (!reply) { xpc_session_cancel(peer); return; }
    xpc_dictionary_set_string(reply, "operation", operation);
    xpc_dictionary_set_data(reply, "body", body, length);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply); if (error) xpc_session_cancel(peer);
}
static void cancel_peer(xpc_session_t peer) { xpc_session_cancel(peer); }
static void identity_digest(const spaces_codex_sealed_identity_t *identity, uint8_t digest[32]) {
    uint8_t bytes[60]; memcpy(bytes, identity->cdhash, 20);
    uint64_t values[5] = {identity->device, identity->inode, identity->size,
        identity->modification_seconds, identity->modification_nanoseconds};
    for (size_t item=0; item<5; item++) for (size_t byte=0; byte<8; byte++)
        bytes[20+item*8+byte] = (uint8_t)(values[item] >> (56-byte*8));
    CC_SHA256(bytes, sizeof(bytes), digest);
}
static bool replace_bytes(void **target, size_t *target_length, const void *body, size_t length) {
    void *copy = malloc(length ? length : 1);
    if (!copy) return false;
    if (length) memcpy(copy, body, length);
    free(*target); *target = copy; *target_length = length; return true;
}
static bool same_ref(const char *first, const char *second) { return !strcmp(first, second); }

spaces_codex_enrollment_supervisor_t *spaces_codex_enrollment_supervisor_create(
    spaces_codex_enrollment_spawn_t spawn, spaces_codex_enrollment_reap_t reap, void *context
) {
    if (!spawn || !reap) return NULL;
    spaces_codex_enrollment_supervisor_t *value = calloc(1, sizeof(*value));
    if (!value) return NULL;
    value->spawn=spawn; value->reap=reap; value->context=context;
    value->lock=dispatch_semaphore_create(1); value->control_lock=dispatch_semaphore_create(1);
    value->spawn_settled=dispatch_semaphore_create(0);
    value->cancel_settled=dispatch_semaphore_create(0);
    value->child=empty_child(); spaces_codex_enrollment_settlement_init(&value->settlement);
    return value;
}
void spaces_codex_enrollment_supervisor_destroy(spaces_codex_enrollment_supervisor_t *value) {
    if (!value) return;
    if (value->child.child > 0) value->reap(value->context, &value->child);
    free(value->terminal); free(value->tombstone); free(value->cancel_receipt); free(value);
}
void spaces_codex_enrollment_supervisor_record_preflight(
    spaces_codex_enrollment_supervisor_t *value, const spaces_codex_preflight_evidence_t *evidence
) {
    if (!value || !evidence || evidence->report.cdhash_length != 20) return;
    dispatch_semaphore_wait(value->lock, DISPATCH_TIME_FOREVER);
    memcpy(value->identity.cdhash, evidence->report.cdhash, 20); value->identity.cdhash_length=20;
    value->identity.device=evidence->report.device; value->identity.inode=evidence->report.inode;
    value->identity.size=evidence->report.size; value->identity.modification_seconds=evidence->report.modification_seconds;
    value->identity.modification_nanoseconds=evidence->report.modification_nanoseconds;
    identity_digest(&value->identity, value->seal_sha256); value->preflight_ready=true;
    dispatch_semaphore_signal(value->lock);
}
bool spaces_codex_enrollment_supervisor_busy(spaces_codex_enrollment_supervisor_t *value) {
    if (!value) return false;
    dispatch_semaphore_wait(value->lock, DISPATCH_TIME_FOREVER);
    bool busy=value->starting_generation || value->generation || value->child.child>0
        || value->custody_fenced || value->cancelling
        || value->active_operation != 0 || value->probe_inflight
        || (value->settlement.claimed && (!value->settlement.complete || !value->settlement.reaped));
    dispatch_semaphore_signal(value->lock); return busy;
}
void spaces_codex_enrollment_supervisor_disconnect(
    spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer
) {
    if (!value || !peer) return;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool owns=value->peer==(uintptr_t)peer;
    bool already_cancelling=owns && value->cancelling
        && !(value->settlement.complete && !value->settlement.reaped);
    uint64_t generation=owns?(value->generation?value->generation:value->starting_generation):0;
    bool retained_terminal=owns && value->terminal!=NULL;
    bool awaiting_spawn=owns && generation && value->starting_generation==generation
        && value->child.child<=0 && !value->settlement.claimed;
    char ref[129]; ref[0]=0;
    if (owns && !already_cancelling) {
        strcpy(ref,value->authentication_ref); value->peer=0;
        value->custody_fenced=value->child.child>0; value->cancelling=true;
    }
    dispatch_semaphore_signal(value->lock);
    if (already_cancelling) {
        (void)dispatch_semaphore_wait(value->cancel_settled,
            dispatch_time(DISPATCH_TIME_NOW,2*NSEC_PER_SEC)); return;
    }
    if (awaiting_spawn) return;
    bool reaped=!owns || spaces_codex_enrollment_settle_internal(value,generation);
    void *terminal=NULL; size_t terminal_length=0;
    bool terminal_ready=!ref[0] || retained_terminal
        || spaces_codex_build_cancel_terminal(generation,ref,&terminal,&terminal_length);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    if (owns && reaped && terminal_ready && value->peer==0
        && (value->generation==generation || value->starting_generation==generation)) {
        value->child=empty_child(); value->custody_fenced=false; value->cancelling=false;
        value->starting_generation=0;
        if (ref[0]) {
            if (!value->terminal)
                replace_bytes(&value->terminal,&value->terminal_length,terminal,terminal_length);
        } else {
            value->orphan_generation=generation; value->generation=0;
            value->authentication_ref[0]=0;
        }
    }
    dispatch_semaphore_signal(value->lock); free(terminal);
    if (owns) dispatch_semaphore_signal(value->cancel_settled);
}
bool spaces_codex_enrollment_supervisor_handles(const char *operation) {
    return operation && (!strcmp(operation,begin_op)||!strcmp(operation,claude_begin_op)||!strcmp(operation,cancel_op)
        ||!strcmp(operation,probe_op)||!strcmp(operation,claude_probe_op)||!strcmp(operation,poll_op));
}

static void handle_begin(spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer,
                         xpc_object_t message, const void *body, size_t length,
                         bool ordinary_idle, uint8_t operation) {
    void *reply=NULL; size_t reply_length=0;
    if (!spaces_harness_enrollment_begin_execute(value,(uintptr_t)peer,operation,
            body,length,ordinary_idle,&reply,&reply_length)) { cancel_peer(peer); return; }
    send_reply(peer,message,operation==28?claude_begin_op:begin_op,reply,reply_length);
    free(reply);
}

static void handle_probe(spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer,
                         xpc_object_t message, const void *body, size_t length,
                         bool ordinary_idle, uint8_t operation) {
    void *reply=NULL; size_t reply_length=0;
    if (!spaces_harness_account_probe_execute(value,(uintptr_t)peer,operation,
            body,length,ordinary_idle,&reply,&reply_length)) { cancel_peer(peer); return; }
    send_reply(peer,message,operation==29?claude_probe_op:probe_op,reply,reply_length);
    free(reply);
}

bool spaces_codex_enrollment_cancel_internal(spaces_codex_enrollment_supervisor_t *value,
                           const void *body, size_t length, void **reply_out, size_t *reply_length_out) {
    spaces_codex_enrollment_fields_t fields;
    if (!reply_out || !reply_length_out
        || !spaces_codex_enrollment_parse_request(21,body,length,&fields)) return false;
    *reply_out=NULL; *reply_length_out=0;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    if (value->probe_inflight) { dispatch_semaphore_signal(value->lock); return false; }
    if (value->cancel_receipt && fields.generation==value->tombstone_generation
        && ((!fields.has_authentication_ref&&!value->tombstone_ref[0])
            || (fields.has_authentication_ref&&same_ref(fields.authentication_ref,value->tombstone_ref)))) {
        bool copied=replace_bytes(reply_out,reply_length_out,value->cancel_receipt,value->cancel_receipt_length);
        dispatch_semaphore_signal(value->lock); return copied;
    }
    bool joins=value->cancelling
        && (fields.generation==value->generation || fields.generation==value->starting_generation)
        && ((!fields.has_authentication_ref&&!value->authentication_ref[0])
            || (fields.has_authentication_ref&&same_ref(fields.authentication_ref,value->authentication_ref)));
    if (joins) {
        dispatch_semaphore_signal(value->lock);
        if (dispatch_semaphore_wait(value->cancel_settled,
            dispatch_time(DISPATCH_TIME_NOW,2*NSEC_PER_SEC))!=0) return false;
        dispatch_semaphore_signal(value->cancel_settled);
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        bool copied=value->cancel_receipt && fields.generation==value->tombstone_generation
            && replace_bytes(reply_out,reply_length_out,value->cancel_receipt,value->cancel_receipt_length);
        dispatch_semaphore_signal(value->lock); return copied;
    }
    bool exact_orphan=!fields.has_authentication_ref && value->orphan_generation==fields.generation;
    bool matches=exact_orphan || (fields.generation==value->generation && value->generation
        && !value->custody_fenced)
        || (fields.generation==value->starting_generation && !fields.has_authentication_ref);
    if (matches && !exact_orphan && value->authentication_ref[0]) matches=fields.has_authentication_ref
        && same_ref(fields.authentication_ref,value->authentication_ref);
    spaces_codex_enrollment_child_t child=empty_child();
    int control_input=-1,control_output=-1;
    spaces_enrollment_settlement_claim_t settlement_claim=SPACES_ENROLLMENT_SETTLEMENT_NONE;
    if (matches && !exact_orphan) {
        while (dispatch_semaphore_wait(value->cancel_settled,DISPATCH_TIME_NOW)==0) {}
        value->custody_fenced=value->child.child>0; value->cancelling=true;
        settlement_claim=spaces_codex_enrollment_settlement_claim(
            &value->settlement,fields.generation,&value->child);
        child=value->settlement.child;
        if (settlement_claim==SPACES_ENROLLMENT_SETTLEMENT_OWNER) {
            control_input=dup(child.control_input_descriptor);
            control_output=dup(child.control_output_descriptor);
        }
    }
    bool awaiting_spawn=matches && !exact_orphan && child.child<=0
        && value->starting_generation==fields.generation;
    dispatch_semaphore_signal(value->lock);
    if (!matches) return false;
    if (awaiting_spawn) {
        if (dispatch_semaphore_wait(value->spawn_settled,
            dispatch_time(DISPATCH_TIME_NOW,500*NSEC_PER_MSEC))!=0) return false;
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        exact_orphan=value->orphan_generation==fields.generation;
        settlement_claim=spaces_codex_enrollment_settlement_claim(
            &value->settlement,fields.generation,&value->child);
        child=value->settlement.child;
        if (settlement_claim==SPACES_ENROLLMENT_SETTLEMENT_OWNER) {
            control_input=dup(child.control_input_descriptor);
            control_output=dup(child.control_output_descriptor);
        }
        bool settled=exact_orphan || (value->generation==fields.generation && child.child>0);
        dispatch_semaphore_signal(value->lock);
        if (!settled) return false;
    }

    void *runtime_reply=NULL; size_t runtime_reply_length=0;
    void *authoritative_terminal=NULL; size_t authoritative_terminal_length=0;
    spaces_codex_enrollment_fields_t runtime_fields; bool runtime_terminal=false,runtime_reaped=false;
    bool runtime_valid=false;
    bool control_owned=false, runtime_protocol_failure=false;
    if (child.child>0 && control_input>=0 && control_output>=0
        && dispatch_semaphore_wait(value->control_lock,
            dispatch_time(DISPATCH_TIME_NOW,100*NSEC_PER_MSEC))==0) {
        control_owned=true;
        bool wrote=spaces_codex_enrollment_write_inner(control_input,21,body,length);
        runtime_reply=wrote?spaces_codex_enrollment_read_inner_deadline(
            control_output,21,&runtime_reply_length,150,
            &runtime_protocol_failure):NULL;
        runtime_valid=runtime_reply && spaces_codex_enrollment_parse_response(
            21,runtime_reply,runtime_reply_length,&runtime_fields,&runtime_terminal,&runtime_reaped)
            && runtime_fields.generation==fields.generation
            && runtime_fields.has_authentication_ref==fields.has_authentication_ref
            && (!fields.has_authentication_ref
                || same_ref(runtime_fields.authentication_ref,fields.authentication_ref));
        if (runtime_valid && fields.has_authentication_ref
            && spaces_codex_enrollment_write_inner(control_input,24,body,length)) {
            bool poll_protocol_failure=false;
            authoritative_terminal=spaces_codex_enrollment_read_inner_deadline(
                control_output,24,&authoritative_terminal_length,150,&poll_protocol_failure);
            spaces_codex_enrollment_fields_t terminal_fields;
            bool terminal_state=false,terminal_reaped=false;
            bool valid_poll=authoritative_terminal
                && spaces_codex_enrollment_parse_response(24,authoritative_terminal,
                    authoritative_terminal_length,&terminal_fields,&terminal_state,&terminal_reaped)
                && terminal_fields.generation==fields.generation
                && same_ref(terminal_fields.authentication_ref,fields.authentication_ref);
            bool valid_terminal=valid_poll && terminal_state;
            if (!valid_terminal) { free(authoritative_terminal); authoritative_terminal=NULL; }
            if (poll_protocol_failure || (authoritative_terminal_length && !valid_poll))
                runtime_protocol_failure=true;
        }
        dispatch_semaphore_signal(value->control_lock);
    }
    if (control_input>=0) close(control_input);
    if (control_output>=0) close(control_output);
    bool had_runtime_reply=runtime_reply!=NULL;
    runtime_valid=control_owned && runtime_valid;
    bool native_reaped=child.child<=0 || (settlement_claim==SPACES_ENROLLMENT_SETTLEMENT_OWNER
        ? finish_owned_settlement(value,&child)
        : spaces_codex_enrollment_settlement_join(&value->settlement,2*NSEC_PER_SEC));
    if (!native_reaped) { free(runtime_reply); free(authoritative_terminal);
        dispatch_semaphore_signal(value->cancel_settled); return false; }
    if (runtime_protocol_failure || (had_runtime_reply && !runtime_valid)) {
        free(runtime_reply); free(authoritative_terminal);
        release_reaped_protocol_failure(value,fields.generation);
        dispatch_semaphore_signal(value->cancel_settled); return false;
    }
    void *reply=NULL; size_t reply_length=0;
    if (runtime_valid) {
        if (!replace_bytes(&reply,&reply_length,runtime_reply,runtime_reply_length)) {
            free(runtime_reply); dispatch_semaphore_signal(value->cancel_settled); return false;
        }
    } else if (!spaces_codex_build_cancel_response(fields.generation,
        fields.has_authentication_ref?fields.authentication_ref:NULL,&reply,&reply_length)) {
        free(runtime_reply); dispatch_semaphore_signal(value->cancel_settled); return false;
    }
    free(runtime_reply);
    void *terminal=authoritative_terminal; size_t terminal_length=authoritative_terminal_length;
    if (fields.has_authentication_ref && !terminal
        && !spaces_codex_build_cancel_terminal(
            fields.generation,fields.authentication_ref,&terminal,&terminal_length)) {
        free(reply); dispatch_semaphore_signal(value->cancel_settled); return false;
    }
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    value->tombstone_generation=fields.generation;
    strcpy(value->tombstone_ref,fields.has_authentication_ref?fields.authentication_ref:"");
    bool cached = (!terminal || replace_bytes(
        &value->terminal,&value->terminal_length,terminal,terminal_length
    )) && replace_bytes(&value->cancel_receipt,&value->cancel_receipt_length,reply,reply_length);
    if (!cached) {
        dispatch_semaphore_signal(value->lock); free(terminal); free(reply);
        dispatch_semaphore_signal(value->cancel_settled); return false;
    }
    if (!exact_orphan) {
        value->custody_fenced=false; value->cancelling=false;
        value->starting_generation=0;
    }
    value->orphan_generation=0;
    if (!fields.has_authentication_ref) {
        if (value->generation==fields.generation) {
            value->generation=0; value->authentication_ref[0]=0; value->peer=0;
        }
    }
    dispatch_semaphore_signal(value->lock);
    free(terminal); *reply_out=reply; *reply_length_out=reply_length;
    dispatch_semaphore_signal(value->cancel_settled); return true;
}

static void handle_cancel(spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer,
                          xpc_object_t message, const void *body, size_t length) {
    void *reply=NULL; size_t reply_length=0;
    if (!spaces_codex_enrollment_cancel_internal(value,body,length,&reply,&reply_length)) {
        cancel_peer(peer); return;
    }
    send_reply(peer,message,cancel_op,reply,reply_length); free(reply);
}

bool spaces_codex_enrollment_copy_terminal_internal(
    spaces_codex_enrollment_supervisor_t *value, const spaces_codex_enrollment_fields_t *fields,
    void **reply, size_t *reply_length
) {
    if (value->tombstone && fields->generation==value->tombstone_generation
        && same_ref(fields->authentication_ref,value->tombstone_ref))
        return replace_bytes(reply,reply_length,value->tombstone,value->tombstone_length);
    bool exact=fields->generation==value->generation
        && same_ref(fields->authentication_ref,value->authentication_ref);
    if (!exact || !value->terminal || value->custody_fenced) return false;
    if (!replace_bytes(reply,reply_length,value->terminal,value->terminal_length)) return false;
    if (fields->acknowledge_terminal) {
        free(value->tombstone); value->tombstone=value->terminal;
        value->tombstone_length=value->terminal_length;
        value->terminal=NULL; value->terminal_length=0;
        value->tombstone_generation=value->generation;
        strcpy(value->tombstone_ref,value->authentication_ref);
        value->generation=0; value->authentication_ref[0]=0; value->peer=0;
    }
    return true;
}

static void handle_poll(spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer,
                        xpc_object_t message, const void *body, size_t length) {
    spaces_codex_enrollment_fields_t fields;
    if (!spaces_codex_enrollment_parse_request(24,body,length,&fields)) { cancel_peer(peer); return; }
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    void *cached_reply=NULL; size_t cached_reply_length=0;
    if (spaces_codex_enrollment_copy_terminal_internal(
        value,&fields,&cached_reply,&cached_reply_length)) {
        dispatch_semaphore_signal(value->lock);
        send_reply(peer,message,poll_op,cached_reply,cached_reply_length); free(cached_reply); return;
    }
    bool exact=fields.generation==value->generation
        && same_ref(fields.authentication_ref,value->authentication_ref);
    bool matches=exact && (value->terminal || value->peer==(uintptr_t)peer) && !value->custody_fenced;
    if (!matches) { dispatch_semaphore_signal(value->lock); cancel_peer(peer); return; }
    if (value->terminal) { dispatch_semaphore_signal(value->lock); cancel_peer(peer); return; }
    if (fields.acknowledge_terminal) { dispatch_semaphore_signal(value->lock); cancel_peer(peer); return; }
    spaces_codex_enrollment_child_t child=value->child;
    int control_input=dup(child.control_input_descriptor);
    int control_output=dup(child.control_output_descriptor);
    dispatch_semaphore_signal(value->lock);
    dispatch_semaphore_wait(value->control_lock,DISPATCH_TIME_FOREVER);
    bool wrote=control_input>=0 && spaces_codex_enrollment_write_inner(control_input,24,body,length);
    size_t reply_length=0; void *reply=wrote&&control_output>=0
        ?spaces_codex_enrollment_read_inner(control_output,24,&reply_length):NULL;
    if (control_input>=0) close(control_input); if (control_output>=0) close(control_output);
    spaces_codex_enrollment_fields_t response; bool terminal=false,reaped=false;
    if (!reply || !spaces_codex_enrollment_parse_response(24,reply,reply_length,&response,&terminal,&reaped)
        || response.generation!=fields.generation || !same_ref(response.authentication_ref,fields.authentication_ref)) {
        dispatch_semaphore_signal(value->control_lock);
        free(reply);
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        bool cancelled=(value->generation==0 && value->tombstone_generation==fields.generation
            && value->cancel_receipt!=NULL) || value->cancelling;
        dispatch_semaphore_signal(value->lock);
        if (!cancelled) cancel_peer(peer);
        return;
    }
    if (terminal) {
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        value->custody_fenced=true; dispatch_semaphore_signal(value->lock);
        dispatch_semaphore_signal(value->control_lock);
        if (!spaces_codex_enrollment_settle_internal(value,fields.generation)) {
            free(reply); cancel_peer(peer); return;
        }
        dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
        value->custody_fenced=false;
        if (!replace_bytes(&value->terminal,&value->terminal_length,reply,reply_length)) {
            dispatch_semaphore_signal(value->lock); free(reply); cancel_peer(peer); return;
        }
        dispatch_semaphore_signal(value->lock);
    } else dispatch_semaphore_signal(value->control_lock);
    send_reply(peer,message,poll_op,reply,reply_length); free(reply);
}

void spaces_codex_enrollment_supervisor_handle(
    spaces_codex_enrollment_supervisor_t *value, xpc_session_t peer, xpc_object_t message,
    const char *operation, bool ordinary_idle
) {
    size_t length=0; const void *body=xpc_dictionary_get_data(message,"body",&length);
    if (!value || !peer || !exact_keys(message) || (!body && length)
        || xpc_get_type(xpc_dictionary_get_value(message,"body"))!=XPC_TYPE_DATA) { cancel_peer(peer); return; }
    uint8_t active_operation = !strcmp(operation,begin_op) ? 20
        : !strcmp(operation,claude_begin_op) ? 28
        : !strcmp(operation,probe_op) ? 22 : !strcmp(operation,claude_probe_op) ? 29 : !strcmp(operation,cancel_op) ? 21 : 24;
    dispatch_semaphore_wait(value->lock, DISPATCH_TIME_FOREVER);
    value->active_operation = active_operation;
    dispatch_semaphore_signal(value->lock);
    if (!strcmp(operation,begin_op)) handle_begin(value,peer,message,body,length,ordinary_idle,20);
    else if (!strcmp(operation,claude_begin_op)) handle_begin(value,peer,message,body,length,ordinary_idle,28);
    else if (!strcmp(operation,probe_op)) handle_probe(value,peer,message,body,length,ordinary_idle,22);
    else if (!strcmp(operation,claude_probe_op)) handle_probe(value,peer,message,body,length,ordinary_idle,29);
    else if (!strcmp(operation,cancel_op)) handle_cancel(value,peer,message,body,length);
    else if (!strcmp(operation,poll_op)) handle_poll(value,peer,message,body,length);
    else cancel_peer(peer);
    dispatch_semaphore_wait(value->lock, DISPATCH_TIME_FOREVER);
    value->active_operation = 0;
    dispatch_semaphore_signal(value->lock);
}

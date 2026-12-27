#include "CodexEnrollmentSupervisorInternal.h"
#include "CodexEnrollmentResponses.h"
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>

#if DEBUG
static bool debug_replace(void **target,size_t *target_length,const void *body,size_t length) {
    void *copy=malloc(length?length:1); if (!copy) return false;
    if (length) memcpy(copy,body,length); free(*target); *target=copy; *target_length=length; return true;
}
static bool test_spawn(void *context,uint64_t generation,const char *mode,
    const spaces_codex_sealed_identity_t *identity,spaces_codex_enrollment_child_t *child) {
    (void)context;(void)generation;(void)mode;(void)identity;(void)child; return false;
}
static bool test_reap(void *context,spaces_codex_enrollment_child_t *child) {
    (void)child; spaces_codex_enrollment_supervisor_t *value=context;
    value->test_reap_calls++; return value->test_reap_result;
}
static bool test_real_reap(void *context,spaces_codex_enrollment_child_t *child) {
    spaces_codex_enrollment_supervisor_t *value=context; value->test_reap_calls++;
    if (child->child<=0) return true;
    if (kill(child->child,SIGKILL)<0&&errno!=ESRCH) return false;
    int status=0; pid_t waited; do { waited=waitpid(child->child,&status,0); }
    while (waited<0&&errno==EINTR); if (waited<0&&errno!=ECHILD) return false;
    int descriptors[4]={child->input_descriptor,child->output_descriptor,
        child->control_input_descriptor,child->control_output_descriptor};
    for (size_t index=0;index<4;index++) if (descriptors[index]>=0) {
        bool duplicate=false; for (size_t prior=0;prior<index;prior++)
            duplicate|=descriptors[prior]==descriptors[index]; if (!duplicate) close(descriptors[index]);
    }
    *child=(spaces_codex_enrollment_child_t){0,0,-1,-1,-1,-1}; return true;
}
void *spaces_codex_enrollment_supervisor_for_testing(bool reap_result) {
    spaces_codex_enrollment_supervisor_t *value=spaces_codex_enrollment_supervisor_create(test_spawn,test_reap,NULL);
    if (value) { value->context=value; value->test_reap_result=reap_result; } return value;
}
void *spaces_codex_enrollment_supervisor_for_real_reap_testing(void) {
    spaces_codex_enrollment_supervisor_t *value=spaces_codex_enrollment_supervisor_create(test_spawn,test_real_reap,NULL);
    if (value) value->context=value; return value;
}
void spaces_codex_enrollment_supervisor_destroy_for_testing(void *opaque) { spaces_codex_enrollment_supervisor_destroy(opaque); }
void spaces_codex_enrollment_supervisor_set_reap_for_testing(void *opaque,bool result) { ((spaces_codex_enrollment_supervisor_t *)opaque)->test_reap_result=result; }
uint32_t spaces_codex_enrollment_supervisor_reap_calls_for_testing(void *opaque) { return ((spaces_codex_enrollment_supervisor_t *)opaque)->test_reap_calls; }
void spaces_codex_enrollment_supervisor_seed_control_for_testing(void *opaque,uint64_t generation,
    const char *ref,int32_t child,int32_t input,int32_t output) {
    spaces_codex_enrollment_supervisor_t *value=opaque; value->generation=generation;
    strcpy(value->authentication_ref,ref); value->peer=1;
    value->child=(spaces_codex_enrollment_child_t){generation,child,-1,-1,input,output};
}
void spaces_codex_enrollment_supervisor_seed_for_testing(void *opaque,uint64_t generation,const char *ref,int32_t child) {
    spaces_codex_enrollment_supervisor_seed_control_for_testing(opaque,generation,ref,child,-1,-1);
}
void spaces_codex_enrollment_supervisor_seed_terminal_for_testing(void *opaque,const void *body,size_t length) {
    spaces_codex_enrollment_supervisor_t *value=opaque; debug_replace(&value->terminal,&value->terminal_length,body,length);
}
void *spaces_codex_enrollment_supervisor_copy_terminal_for_testing(void *opaque,size_t *length) {
    spaces_codex_enrollment_supervisor_t *value=opaque; void *copy=NULL;
    return length&&value->terminal&&debug_replace(&copy,length,value->terminal,value->terminal_length)?copy:NULL;
}
void *spaces_codex_enrollment_supervisor_poll_cached_for_testing(void *opaque,uint64_t generation,
    const char *ref,bool acknowledge,size_t *length) {
    spaces_codex_enrollment_fields_t fields={0}; void *copy=NULL; fields.generation=generation;
    fields.acknowledge_terminal=acknowledge; if (!ref||strlen(ref)>SPACES_CODEX_ENROLLMENT_MAX_REF) return NULL;
    strcpy(fields.authentication_ref,ref); spaces_codex_enrollment_supervisor_t *value=opaque;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool found=spaces_codex_enrollment_copy_terminal_internal(value,&fields,&copy,length);
    dispatch_semaphore_signal(value->lock); return found?copy:NULL;
}
void spaces_codex_enrollment_supervisor_disconnect_for_testing(void *opaque) {
    spaces_codex_enrollment_supervisor_t *value=opaque; value->peer=1;
    spaces_codex_enrollment_supervisor_disconnect(value,(xpc_session_t)1);
}
uint64_t spaces_codex_enrollment_supervisor_generation_for_testing(void *opaque) { return ((spaces_codex_enrollment_supervisor_t *)opaque)->generation; }
bool spaces_codex_enrollment_supervisor_busy_for_testing(void *opaque) { return spaces_codex_enrollment_supervisor_busy(opaque); }
void spaces_codex_enrollment_supervisor_lock_control_for_testing(void *opaque) { dispatch_semaphore_wait(((spaces_codex_enrollment_supervisor_t *)opaque)->control_lock,DISPATCH_TIME_FOREVER); }
void spaces_codex_enrollment_supervisor_unlock_control_for_testing(void *opaque) { dispatch_semaphore_signal(((spaces_codex_enrollment_supervisor_t *)opaque)->control_lock); }
bool spaces_codex_enrollment_supervisor_has_terminal_for_testing(void *opaque) { return ((spaces_codex_enrollment_supervisor_t *)opaque)->terminal!=NULL; }
void spaces_codex_enrollment_supervisor_record_orphan_for_testing(void *opaque,uint64_t generation) { ((spaces_codex_enrollment_supervisor_t *)opaque)->orphan_generation=generation; }
bool spaces_codex_enrollment_supervisor_cancel_for_testing(void *opaque,const void *body,size_t length) {
    void *reply=NULL; size_t reply_length=0; bool result=spaces_codex_enrollment_cancel_internal(
        opaque,body,length,&reply,&reply_length); free(reply); return result;
}
bool spaces_codex_enrollment_supervisor_terminal_settle_for_testing(void *opaque,const void *body,size_t length) {
    spaces_codex_enrollment_supervisor_t *value=opaque; spaces_codex_enrollment_fields_t fields;
    bool terminal=false,reaped=false; if (!spaces_codex_enrollment_parse_response(
        24,body,length,&fields,&terminal,&reaped)||!terminal) return false;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool exact=fields.generation==value->generation&&!strcmp(fields.authentication_ref,value->authentication_ref);
    if (exact) value->custody_fenced=true; dispatch_semaphore_signal(value->lock);
    if (!exact||!spaces_codex_enrollment_settle_internal(value,fields.generation)) return false;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    bool stored=debug_replace(&value->terminal,&value->terminal_length,body,length);
    value->custody_fenced=false; value->cancelling=false; dispatch_semaphore_signal(value->lock); return stored;
}
bool spaces_codex_enrollment_supervisor_probe_hang_for_testing(
    void *opaque,uint64_t generation,int32_t child,int32_t output
) {
    spaces_codex_enrollment_supervisor_t *value=opaque;
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    if (value->starting_generation||value->generation||value->child.child>0) {
        dispatch_semaphore_signal(value->lock); return false;
    }
    if (value->settlement.complete) spaces_codex_enrollment_settlement_reset(&value->settlement);
    value->starting_generation=generation;
    value->child=(spaces_codex_enrollment_child_t){generation,child,-1,output,-1,-1};
    int route=dup(output); dispatch_semaphore_signal(value->lock);
    size_t length=0; bool protocol_failure=false;
    void *reply=route>=0?spaces_codex_enrollment_read_inner_deadline(
        route,22,&length,100,&protocol_failure):NULL;
    if (route>=0) close(route); free(reply);
    bool reaped=spaces_codex_enrollment_settle_internal(value,generation);
    dispatch_semaphore_wait(value->lock,DISPATCH_TIME_FOREVER);
    value->starting_generation=0; bool clear=value->child.child<=0;
    dispatch_semaphore_signal(value->lock); return !reply&&reaped&&clear;
}
void *spaces_codex_enrollment_cancel_response_for_testing(uint64_t generation,const char *ref,size_t *length) {
    void *body=NULL; return length&&spaces_codex_build_cancel_response(generation,ref,&body,length)?body:NULL;
}
void *spaces_codex_enrollment_cancel_terminal_for_testing(uint64_t generation,const char *ref,size_t *length) {
    void *body=NULL; return length&&spaces_codex_build_cancel_terminal(generation,ref,&body,length)?body:NULL;
}
#endif

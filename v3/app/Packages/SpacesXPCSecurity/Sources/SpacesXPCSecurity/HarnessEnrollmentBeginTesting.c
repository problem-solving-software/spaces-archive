#include "HarnessEnrollmentBegin.h"
#include "CodexEnrollmentSupervisorInternal.h"
#include "SpacesHarnessEnrollmentTesting.h"
#include "SpacesXPCEnrollment.h"

#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if DEBUG
typedef struct {
    bool reap_result, partial_spawn, partial_spawn_without_pid, disconnect_during_spawn, disconnect_during_response;
    uint32_t spawns, reaps;
    uint8_t operation;
    char mode[64];
    int input_read, output_write;
    spaces_codex_sealed_identity_t identity;
    spaces_codex_enrollment_supervisor_t *supervisor;
    uint8_t body[512]; size_t body_length;
    void **published_reply; size_t *published_length;
    bool reply_withheld_at_reap;
    pthread_t responder; bool responder_started;
} begin_fixture_t;

static size_t varint(uint8_t *out, uint64_t value) {
    size_t length=0;
    do { uint8_t byte=value&127; value>>=7; out[length++]=byte|(value?128:0); } while (value);
    return length;
}
static size_t field(uint8_t *out, size_t offset, uint8_t number, const void *body, size_t length) {
    out[offset++]=(uint8_t)(number<<3|2); offset+=varint(out+offset,length);
    memcpy(out+offset,body,length); return offset+length;
}
static size_t begin_request(uint8_t *out, uint64_t generation, const uint8_t seal[32], bool claude) {
    const char *harness=claude?"anthropic.claude-code":"openai.codex-app-server";
    const char *provider=claude?"spaces.provider-state.claude-code.default.v1"
        :"spaces.provider-state.codex.default.v1";
    size_t length=0; out[length++]=8; length+=varint(out+length,generation);
    length=field(out,length,2,harness,strlen(harness));
    length=field(out,length,3,provider,strlen(provider));
    length=field(out,length,4,"auth.host_login",15);
    out[length++]=42; out[length++]=32; memcpy(out+length,seal,32); return length+32;
}
static size_t begin_response(uint8_t *out, bool claude) {
    const char *ref=claude?"claude-auth-ref":"codex-auth-ref";
    const char *url=claude
        ?"https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback"
        :"https://auth.openai.com/authorize?state=fixture";
    static const uint8_t expiry[]={8,1}; size_t length=0;
    length=field(out,length,1,ref,strlen(ref));
    length=field(out,length,2,url,strlen(url));
    length=field(out,length,3,expiry,sizeof(expiry));
    out[length++]=32; out[length++]=1; return length;
}
static void *respond_after_eof(void *opaque) {
    begin_fixture_t *fixture=opaque; uint8_t byte;
    while (read(fixture->input_read,&byte,1)>0) {}
    uint8_t response[512]; size_t length=begin_response(response,fixture->operation==28);
    if (fixture->disconnect_during_response)
        spaces_codex_enrollment_supervisor_disconnect(fixture->supervisor,(xpc_session_t)1);
    (void)spaces_codex_enrollment_write_inner(fixture->output_write,
        fixture->operation,response,length);
    close(fixture->input_read); fixture->input_read=-1;
    close(fixture->output_write); fixture->output_write=-1; return NULL;
}
static bool fixture_spawn(void *opaque, uint64_t generation, const char *mode,
    const spaces_codex_sealed_identity_t *identity, spaces_codex_enrollment_child_t *child) {
    begin_fixture_t *fixture=opaque; fixture->spawns++;
    fixture->identity=*identity; strncpy(fixture->mode,mode,sizeof(fixture->mode)-1);
    int input[2],output[2]; if (pipe(input)||pipe(output)) return false;
    fixture->input_read=input[0]; fixture->output_write=output[1];
    *child=(spaces_codex_enrollment_child_t){generation,
        fixture->partial_spawn_without_pid?0:4321,input[1],output[0],-1,-1};
    if (fixture->partial_spawn) return false;
    if (fixture->disconnect_during_spawn) {
        spaces_codex_enrollment_supervisor_disconnect(fixture->supervisor,(xpc_session_t)1);
        return false;
    }
    fixture->responder_started=pthread_create(&fixture->responder,NULL,respond_after_eof,fixture)==0;
    return fixture->responder_started;
}
static bool fixture_reap(void *opaque, spaces_codex_enrollment_child_t *child) {
    begin_fixture_t *fixture=opaque; fixture->reaps++;
    fixture->reply_withheld_at_reap=fixture->published_reply
        && *fixture->published_reply==NULL && fixture->published_length
        && *fixture->published_length==0;
    if (!fixture->reap_result) return false;
    int descriptors[4]={child->input_descriptor,child->output_descriptor,
        child->control_input_descriptor,child->control_output_descriptor};
    for (size_t index=0;index<4;index++) if (descriptors[index]>=0) {
        bool duplicate=false; for (size_t prior=0;prior<index;prior++) duplicate|=descriptors[prior]==descriptors[index];
        if (!duplicate) close(descriptors[index]);
    }
    *child=(spaces_codex_enrollment_child_t){0,0,-1,-1,-1,-1}; return true;
}
static void evidence(spaces_codex_preflight_evidence_t *value, uint8_t marker) {
    memset(value,0,sizeof(*value)); value->report.cdhash_length=20;
    for (size_t index=0;index<20;index++) value->report.cdhash[index]=marker+index;
    value->report.device=11+marker; value->report.inode=22+marker;
    value->report.size=33+marker; value->report.modification_seconds=44+marker;
    value->report.modification_nanoseconds=55+marker;
}

bool spaces_harness_enrollment_begin_scenario_for_testing(
    uint8_t scenario, spaces_harness_enrollment_begin_test_result_t *result) {
    if (!result || scenario>9) return false; memset(result,0,sizeof(*result));
    bool claude=scenario==1 || scenario==3 || scenario==6 || scenario==8;
    begin_fixture_t fixture={.reap_result=scenario!=7,.input_read=-1,.output_write=-1,
        .partial_spawn=scenario==5 || scenario==9,
        .partial_spawn_without_pid=scenario==9,.disconnect_during_spawn=scenario==6,
        .disconnect_during_response=scenario==8};
    spaces_codex_enrollment_supervisor_t *value=spaces_codex_enrollment_supervisor_create(
        fixture_spawn,fixture_reap,&fixture); if (!value) return false; fixture.supervisor=value;
    spaces_codex_preflight_evidence_t codex; evidence(&codex,1);
    spaces_claude_code_preflight_evidence_t claude_evidence={0};
    memcpy(&claude_evidence.report,&codex.report,sizeof(codex.report)); claude_evidence.report.cdhash[0]=161;
    spaces_codex_enrollment_supervisor_record_preflight(value,&codex);
    spaces_codex_enrollment_supervisor_record_claude_preflight(value,&claude_evidence);
    const uint8_t *seal=claude?value->claude_seal_sha256:value->seal_sha256;
    fixture.body_length=begin_request(fixture.body,9,seal,claude);
    uint8_t operation=claude?28:20;
    fixture.operation=operation;
    if (scenario==2) { fixture.body_length=begin_request(fixture.body,9,value->seal_sha256,true); operation=20; }
    if (scenario==3) fixture.body[fixture.body_length-1]^=1;
    if (scenario==4) { value->generation=77; value->peer=1; }
    void *reply=NULL; size_t reply_length=0;
    fixture.published_reply=&reply; fixture.published_length=&reply_length;
    result->accepted=spaces_harness_enrollment_begin_execute(value,1,operation,
        fixture.body,fixture.body_length,true,&reply,&reply_length);
    result->reply_published=reply!=NULL && reply_length>0;
    if (fixture.responder_started) pthread_join(fixture.responder,NULL);
    result->busy=spaces_codex_enrollment_supervisor_busy(value);
    result->spawn_calls=fixture.spawns; result->reap_calls=fixture.reaps;
    result->operation=fixture.operation; memcpy(result->identity_cdhash,fixture.identity.cdhash,20);
    strncpy(result->spawn_mode,fixture.mode,sizeof(result->spawn_mode)-1);
    result->retained_generation=value->generation;
    strncpy(result->retained_authentication_ref,value->authentication_ref,128);
    result->retained_reference=value->authentication_ref[0]!=0;
    result->expected_spawn_mode=!strcmp(fixture.mode,
        operation==28?"--claude-code-enrollment":"--codex-enrollment");
    result->custody_fenced=value->custody_fenced;
    if (scenario==7 || scenario==8 || scenario==6 || scenario==0 || scenario==1) {
        spaces_codex_enrollment_supervisor_disconnect(value,(xpc_session_t)1);
        result->child_reaped=fixture.reaps>0 && (scenario!=7 || value->custody_fenced);
        if (scenario==7) {
            result->reap_calls=fixture.reaps; result->custody_fenced=value->custody_fenced;
            result->busy=spaces_codex_enrollment_supervisor_busy(value);
            fixture.reap_result=true; (void)spaces_codex_enrollment_settle_internal(value,9);
        }
    }
    if (scenario!=7) result->reap_calls=fixture.reaps;
    result->peer_released=value->peer==0;
    result->reply_withheld_at_reap=fixture.reply_withheld_at_reap;
    free(reply); spaces_codex_enrollment_supervisor_destroy(value); return true;
}
#endif

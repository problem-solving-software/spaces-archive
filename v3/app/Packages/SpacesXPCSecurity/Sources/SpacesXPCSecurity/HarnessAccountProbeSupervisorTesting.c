#include "HarnessAccountProbeSupervisor.h"
#include "CodexEnrollmentSupervisorInternal.h"
#include "ClaudeCodeAccountProbeBroker.h"
#include "SpacesXPCEnrollment.h"
#include <unistd.h>
#include <string.h>
#include <stdlib.h>

#if DEBUG
typedef struct {
    bool reap, disconnect_during_spawn, malformed_response;
    uint32_t spawns, reaps;
    uint8_t operation;
    bool local_account_lane;
    int input_read;
    spaces_codex_sealed_identity_t identity;
    spaces_codex_enrollment_supervisor_t *supervisor;
    uint8_t body[256];
    size_t body_length;
    void **published_reply;
    size_t *published_length;
    bool nested_probe_rejected, result_withheld_at_reap;
} probe_fixture_t;

static bool fixture_spawn(void *opaque, uint64_t generation, const char *mode,
    const spaces_codex_sealed_identity_t *identity, spaces_codex_enrollment_child_t *child
) {
    probe_fixture_t *fixture=opaque;
    fixture->spawns++;
    if (!strcmp(mode,"--claude-code-account-probe")) fixture->operation=29;
    else if (!strcmp(mode,"--claude-code-local-account-probe")) {
        // A distinct one-shot lane, so a managed lane can never read the local account.
        fixture->operation=29; fixture->local_account_lane=true;
    }
    else if (!strcmp(mode,"--codex-account-probe")) fixture->operation=22;
    else return false;
    fixture->identity=*identity;
    void *nested_reply=NULL;
    size_t nested_length=0;
    fixture->nested_probe_rejected=!spaces_harness_account_probe_execute(
        fixture->supervisor,2,fixture->operation,fixture->body,fixture->body_length,
        true,&nested_reply,&nested_length);
    free(nested_reply);
    if (fixture->disconnect_during_spawn)
        spaces_codex_enrollment_supervisor_disconnect(fixture->supervisor,(xpc_session_t)1);

    int input[2],output[2];
    if (pipe(input)) return false;
    if (pipe(output)) { close(input[0]); close(input[1]); return false; }
    uint8_t response[2]={0x08,fixture->malformed_response?0x02:0x01};
    bool wrote=fixture->operation==29
        ? spaces_claude_account_probe_write_inner(output[1],response,sizeof(response))
        : spaces_codex_enrollment_write_inner(output[1],22,response,sizeof(response));
    close(output[1]);
    if (!wrote) { close(input[0]); close(input[1]); close(output[0]); return false; }
    fixture->input_read=input[0];
    *child=(spaces_codex_enrollment_child_t){generation,1,input[1],output[0],-1,-1};
    return true;
}

static bool fixture_reap(void *opaque, spaces_codex_enrollment_child_t *child) {
    probe_fixture_t *fixture=opaque;
    fixture->reaps++;
    fixture->result_withheld_at_reap=*fixture->published_reply==NULL
        && *fixture->published_length==0
        && spaces_codex_enrollment_supervisor_busy(fixture->supervisor);
    if (!fixture->reap) return false;
    if (fixture->input_read>=0) { close(fixture->input_read); fixture->input_read=-1; }
    int descriptors[4]={child->input_descriptor,child->output_descriptor,
        child->control_input_descriptor,child->control_output_descriptor};
    for (size_t index=0; index<4; index++) {
        if (descriptors[index]<0) continue;
        bool duplicate=false;
        for (size_t prior=0; prior<index; prior++)
            duplicate|=descriptors[prior]==descriptors[index];
        if (!duplicate) close(descriptors[index]);
    }
    *child=(spaces_codex_enrollment_child_t){0,0,-1,-1,-1,-1};
    return true;
}

static void evidence(spaces_codex_preflight_evidence_t *value, uint8_t marker) {
    memset(value,0,sizeof(*value));
    value->report.cdhash_length=20;
    for (size_t index=0; index<20; index++) value->report.cdhash[index]=marker+index;
    value->report.device=11+marker;
    value->report.inode=22+marker;
    value->report.size=33+marker;
    value->report.modification_seconds=44+marker;
    value->report.modification_nanoseconds=55+marker;
}

static size_t varint(uint8_t *output, uint64_t value) {
    size_t length=0;
    do {
        uint8_t byte=value&127;
        value>>=7;
        output[length++]=byte|(value?128:0);
    } while (value);
    return length;
}

static size_t request(uint8_t *output, uint64_t generation, const uint8_t seal[32], bool claude,
    bool local_account
) {
    const char *harness=claude?"anthropic.claude-code":"openai.codex-app-server";
    const char *state=local_account?"spaces.provider-state.claude-code.local-user.v1"
        :claude?"spaces.provider-state.claude-code.default.v1"
        :"spaces.provider-state.codex.default.v1";
    size_t length=0;
    output[length++]=8;
    length+=varint(output+length,generation);
    output[length++]=18;
    length+=varint(output+length,strlen(harness));
    memcpy(output+length,harness,strlen(harness));
    length+=strlen(harness);
    output[length++]=26;
    length+=varint(output+length,strlen(state));
    memcpy(output+length,state,strlen(state));
    length+=strlen(state);
    output[length++]=34;
    output[length++]=32;
    memcpy(output+length,seal,32);
    return length+32;
}

bool spaces_harness_account_probe_scenario_for_testing(
    uint8_t scenario, spaces_harness_account_probe_test_result_t *result
) {
    if (!result || scenario>10) return false;
    memset(result,0,sizeof(*result));
    bool claude=scenario==1 || scenario>=5;
    // Scenario 10: the same Claude operation, naming the local-user account source instead.
    bool local_account=scenario==10;
    probe_fixture_t fixture={.reap=scenario!=5,.input_read=-1,
        .disconnect_during_spawn=scenario==7,.malformed_response=scenario==9};
    spaces_codex_enrollment_supervisor_t *value=spaces_codex_enrollment_supervisor_create(
        fixture_spawn,fixture_reap,&fixture);
    if (!value) return false;
    fixture.supervisor=value;
    spaces_codex_preflight_evidence_t codex;
    evidence(&codex,1);
    spaces_claude_code_preflight_evidence_t claude_evidence={0};
    memcpy(&claude_evidence.report,&codex.report,sizeof(codex.report));
    claude_evidence.report.cdhash[0]=161;
    spaces_codex_enrollment_supervisor_record_preflight(value,&codex);
    spaces_codex_enrollment_supervisor_record_claude_preflight(value,&claude_evidence);
    const uint8_t *seal=claude?value->claude_seal_sha256:value->seal_sha256;
    if (scenario==8) seal=value->seal_sha256;
    fixture.body_length=request(fixture.body,9,seal,claude,local_account);
    if (scenario==2) fixture.body[fixture.body_length-1]^=1;
    if (scenario==6) spaces_codex_enrollment_supervisor_record_claude_preflight(value,NULL);
    if (scenario==4) { value->generation=77; value->peer=1; }
    void *reply=NULL;
    size_t reply_length=0;
    fixture.published_reply=&reply;
    fixture.published_length=&reply_length;
    result->accepted=spaces_harness_account_probe_execute(value,1,claude?29:22,
        fixture.body,fixture.body_length,scenario!=3,&reply,&reply_length);
    free(reply);
    reply=NULL;
    reply_length=0;
    if (scenario==5) {
        result->second_probe_rejected=!spaces_harness_account_probe_execute(value,1,29,
            fixture.body,fixture.body_length,true,&reply,&reply_length);
        free(reply);
    }
    result->busy=spaces_codex_enrollment_supervisor_busy(value);
    result->spawn_calls=fixture.spawns;
    result->reap_calls=fixture.reaps;
    result->nested_probe_rejected=fixture.nested_probe_rejected;
    result->result_withheld_at_reap=fixture.result_withheld_at_reap;
    result->codex_preflight_retained=value->preflight_ready;
    result->peer_released=value->peer==0;
    result->operation=fixture.operation;
    result->local_account_lane=fixture.local_account_lane;
    memcpy(result->identity_cdhash,fixture.identity.cdhash,20);
    // The failed-reap assertion retains custody; finish the fake child's resources afterward.
    if (scenario==5) { fixture.reap=true; (void)spaces_codex_enrollment_settle_internal(value,9); }
    spaces_codex_enrollment_supervisor_destroy(value);
    return true;
}
#endif

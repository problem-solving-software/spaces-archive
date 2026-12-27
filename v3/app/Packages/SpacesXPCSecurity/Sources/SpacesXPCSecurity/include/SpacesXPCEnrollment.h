#ifndef SPACES_XPC_ENROLLMENT_H
#define SPACES_XPC_ENROLLMENT_H
#include "SpacesEnrollmentAuthorizationURL.h"
#include "SpacesLocalProviderProfile.h"
#include "SpacesLocalProviderRuntimeProfile.h"
#include "SpacesLocalProviderAccountDetail.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

typedef enum {
    SPACES_CODEX_PROFILE_ABSENT = 0,
    SPACES_CODEX_PROFILE_PARTIAL = 1,
    SPACES_CODEX_PROFILE_UNSAFE = 2,
    SPACES_CODEX_PROFILE_READY = 3,
} spaces_codex_profile_state_t;

typedef enum {
    SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN = 0,
    SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT = 1,
    SPACES_CODEX_PROFILE_BOOTSTRAP_PARTIAL = 2,
    SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE = 3,
    SPACES_CODEX_PROFILE_BOOTSTRAP_READY = 4,
} spaces_codex_profile_bootstrap_state_t;

typedef enum {
    SPACES_CODEX_PROFILE_REASON_NONE = 0,
    SPACES_CODEX_PROFILE_REASON_OWNER = 1,
    SPACES_CODEX_PROFILE_REASON_MODE = 2,
    SPACES_CODEX_PROFILE_REASON_SYMLINK = 3,
    SPACES_CODEX_PROFILE_REASON_ANCESTOR = 4,
    SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL = 5,
} spaces_codex_profile_reason_t;

typedef struct {
    spaces_codex_profile_bootstrap_state_t state;
    spaces_codex_profile_reason_t reason;
} spaces_codex_profile_bootstrap_projection_t;

int32_t spaces_worker_broker_client_prepare_codex_profile(
    spaces_worker_broker_client_t client,
    spaces_codex_profile_bootstrap_projection_t *projection
);

#if DEBUG
#include <xpc/xpc.h>
#include "SpacesHarnessEnrollmentTesting.h"
bool spaces_codex_profile_bootstrap_handles(const char *operation);
bool spaces_codex_authorization_url_valid_for_testing(const char *value, size_t length);
void *spaces_codex_enrollment_read_inner_deadline_for_testing(
    int descriptor, uint16_t operation, size_t *body_length,
    uint32_t timeout_milliseconds, bool *protocol_failure
);
bool spaces_codex_profile_bootstrap_request_valid_for_testing(xpc_object_t request);
bool spaces_codex_profile_bootstrap_admitted_for_testing(
    xpc_object_t request, bool broker_idle
);
bool spaces_codex_profile_bootstrap_parse_reply_for_testing(
    xpc_object_t reply, spaces_codex_profile_bootstrap_projection_t *projection
);
spaces_codex_profile_bootstrap_projection_t
spaces_prepare_codex_profile_bootstrap_at_for_testing(
    const char *provider_home, uid_t expected_owner
);
spaces_codex_profile_bootstrap_projection_t
spaces_prepare_resolved_codex_profile_at_for_testing(const char *user_home, uid_t expected_owner);
#endif

typedef void (*spaces_codex_profile_post_create_hook_t)(const char *, void *);

spaces_codex_profile_state_t spaces_prepare_codex_provider_profile_layout(
    const char *provider_home
);

#if DEBUG
spaces_codex_profile_state_t spaces_codex_provider_profile_state_for_testing(
    const char *provider_home, uid_t expected_owner
);
spaces_codex_profile_state_t spaces_prepare_codex_provider_profile_layout_for_testing(
    const char *provider_home, uid_t expected_owner,
    spaces_codex_profile_post_create_hook_t post_create_hook, void *hook_context
);
bool spaces_resolve_codex_provider_profile_at_for_testing(
    const char *user_home, uid_t expected_owner, bool create,
    char **provider_home, char **temporary_directory
);
bool spaces_codex_enrollment_body_valid_for_testing(
    uint16_t operation, bool response, const void *body, size_t body_length
);
bool spaces_codex_enrollment_write_inner_for_testing(
    int descriptor, uint16_t operation, const void *body, size_t body_length
);
bool spaces_claude_account_probe_body_valid_for_testing(
    bool response, const void *body, size_t body_length
);
bool spaces_claude_account_probe_write_inner_for_testing(
    int descriptor, const void *body, size_t body_length
);
/* -1 refused, 0 managed account source, 1 local-user account source. */
int32_t spaces_claude_account_probe_request_source_for_testing(
    const void *body, size_t body_length
);
void *spaces_codex_enrollment_supervisor_for_testing(bool reap_result);
void *spaces_codex_enrollment_supervisor_for_real_reap_testing(void);
void spaces_codex_enrollment_supervisor_destroy_for_testing(void *supervisor);
void spaces_codex_enrollment_supervisor_set_reap_for_testing(void *supervisor, bool result);
uint32_t spaces_codex_enrollment_supervisor_reap_calls_for_testing(void *supervisor);
void spaces_codex_enrollment_supervisor_seed_for_testing(
    void *supervisor, uint64_t generation, const char *authentication_ref, int32_t child
);
void spaces_codex_enrollment_supervisor_seed_control_for_testing(
    void *supervisor, uint64_t generation, const char *authentication_ref, int32_t child,
    int32_t control_input, int32_t control_output
);
void spaces_codex_enrollment_supervisor_seed_terminal_for_testing(
    void *supervisor, const void *body, size_t body_length
);
void *spaces_codex_enrollment_supervisor_copy_terminal_for_testing(
    void *supervisor, size_t *body_length
);
void *spaces_codex_enrollment_supervisor_poll_cached_for_testing(
    void *supervisor, uint64_t generation, const char *authentication_ref,
    bool acknowledge_terminal, size_t *body_length
);
void spaces_codex_enrollment_supervisor_disconnect_for_testing(void *supervisor);
uint64_t spaces_codex_enrollment_supervisor_generation_for_testing(void *supervisor);
bool spaces_codex_enrollment_supervisor_busy_for_testing(void *supervisor);
void spaces_codex_enrollment_supervisor_lock_control_for_testing(void *supervisor);
void spaces_codex_enrollment_supervisor_unlock_control_for_testing(void *supervisor);
bool spaces_codex_enrollment_supervisor_has_terminal_for_testing(void *supervisor);
void spaces_codex_enrollment_supervisor_record_orphan_for_testing(
    void *supervisor, uint64_t generation
);
bool spaces_codex_enrollment_supervisor_cancel_for_testing(
    void *supervisor, const void *body, size_t body_length
);
bool spaces_codex_enrollment_supervisor_terminal_settle_for_testing(
    void *supervisor, const void *body, size_t body_length
);
bool spaces_codex_enrollment_supervisor_probe_hang_for_testing(
    void *supervisor, uint64_t generation, int32_t child, int32_t output_descriptor
);
void *spaces_codex_enrollment_read_inner_main_for_testing(
    int descriptor, uint16_t operation, size_t *body_length
);
void *spaces_codex_enrollment_cancel_response_for_testing(
    uint64_t generation, const char *authentication_ref, size_t *body_length
);
void *spaces_codex_enrollment_cancel_terminal_for_testing(
    uint64_t generation, const char *authentication_ref, size_t *body_length
);
void *spaces_codex_enrollment_read_inner_for_testing(
    int descriptor, uint16_t operation, size_t *body_length
);
#endif

int32_t spaces_worker_broker_client_codex_enrollment_exchange(
    spaces_worker_broker_client_t client, uint16_t operation,
    const void *body, size_t body_length, void **reply_body, size_t *reply_body_length
);
int32_t spaces_worker_broker_client_claude_account_probe_exchange(
    spaces_worker_broker_client_t client, const void *body, size_t body_length,
    void **reply_body, size_t *reply_body_length
);

typedef bool (*spaces_presence_prepare_handler_t)(
    void *context, const char *session_uid, const char *principal_uid,
    const char *client_uid, const uint8_t request_sha256[32],
    const uint8_t ui_peer_sha256[32]
);
typedef void (*spaces_presence_disconnect_handler_t)(void *context);

void *spaces_host_agent_presence_service_start(
    spaces_presence_prepare_handler_t prepare,
    spaces_presence_disconnect_handler_t disconnect, void *context
);
void spaces_host_agent_presence_service_cancel(void *service);
#if DEBUG
bool spaces_host_agent_presence_service_lifetime_for_testing(uint32_t concurrent_stops);
#endif
bool spaces_prepare_harness_authentication_presence(
    const char *session_uid, const char *principal_uid, const char *client_uid,
    const uint8_t request_sha256[32]
);

#if DEBUG
typedef struct {
    bool accepted;
    bool busy;
    uint32_t spawn_calls;
    uint32_t reap_calls;
    bool nested_probe_rejected;
    bool result_withheld_at_reap, second_probe_rejected, codex_preflight_retained, peer_released;
    /* True when the selector the request named routed the probe to the local-user lane. */
    bool local_account_lane;
    uint8_t operation;
    uint8_t identity_cdhash[SPACES_CODEX_REPORT_CDHASH_LENGTH];
} spaces_harness_account_probe_test_result_t;
bool spaces_harness_account_probe_scenario_for_testing(
    uint8_t scenario, spaces_harness_account_probe_test_result_t *result
);
#endif

#endif

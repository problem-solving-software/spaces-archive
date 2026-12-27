#include "CodexProfileBootstrapBroker.h"
#include "CodexProviderProfile.h"
#include "ClaudeProviderProfileObservation.h"

#include <dispatch/dispatch.h>
#include <string.h>
#include <sysexits.h>
#include <stdatomic.h>

typedef struct {
    const char *request;
    const char *selector;
    const char *result;
    bool claude;
} profile_policy_t;

static const profile_policy_t codex_policy = {
    "spaces.worker.prepare-codex-profile.v1",
    "spaces.provider-state.codex.default.v1",
    "spaces.worker.codex-profile-result.v1",
    false
};
static const profile_policy_t claude_policy = {
    "spaces.worker.observe-claude-profile.v1",
    "spaces.provider-state.claude-code.default.v1",
    "spaces.worker.claude-profile-result.v1",
    true
};
static atomic_bool profile_bootstrap_active = false;

static bool exact_keys(xpc_object_t value, const char *const *keys, size_t expected) {
    if (!value || xpc_get_type(value) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(value, ^bool(const char *key, xpc_object_t item) {
        (void)item;
        count++;
        bool found = false;
        for (size_t index = 0; index < expected; index++) {
            if (!strcmp(key, keys[index])) found = true;
        }
        if (!found) valid = false;
        return valid;
    });
    return valid && count == expected;
}

static const profile_policy_t *policy_for_operation(const char *operation) {
    if (operation && !strcmp(operation, codex_policy.request)) return &codex_policy;
    if (operation && !strcmp(operation, claude_policy.request)) return &claude_policy;
    return NULL;
}

static bool valid_request(xpc_object_t message, const profile_policy_t *policy) {
    const char *keys[] = {"operation", "selector"};
    const char *operation = xpc_dictionary_get_string(message, "operation");
    const char *selector = xpc_dictionary_get_string(message, "selector");
    return policy && exact_keys(message, keys, 2) && operation && !strcmp(operation, policy->request)
        && selector && !strcmp(selector, policy->selector);
}

static bool admitted(xpc_object_t message, const profile_policy_t *policy, bool broker_idle) {
    return broker_idle && valid_request(message, policy);
}

static bool valid_projection(spaces_codex_profile_bootstrap_projection_t value) {
    if (value.state == SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN
        || value.state == SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT
        || value.state == SPACES_CODEX_PROFILE_BOOTSTRAP_PARTIAL
        || value.state == SPACES_CODEX_PROFILE_BOOTSTRAP_READY) {
        return value.reason == SPACES_CODEX_PROFILE_REASON_NONE;
    }
    return value.state == SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE
        && value.reason >= SPACES_CODEX_PROFILE_REASON_OWNER
        && value.reason <= SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL;
}

static bool parse_reply(
    xpc_object_t reply, const profile_policy_t *policy,
    spaces_codex_profile_bootstrap_projection_t *projection
) {
    const char *keys[] = {"operation", "body"};
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    size_t length = 0;
    const uint8_t *body = xpc_dictionary_get_data(reply, "body", &length);
    if (!projection || !exact_keys(reply, keys, 2) || !operation || !policy
        || strcmp(operation, policy->result) || !body || length != 2) return false;
    spaces_codex_profile_bootstrap_projection_t parsed = {body[0], body[1]};
    if (!valid_projection(parsed)) return false;
    *projection = parsed;
    return true;
}

static void handle_inner(xpc_session_t peer, xpc_object_t message, bool broker_idle) {
    const char *operation = xpc_dictionary_get_string(message, "operation");
    const profile_policy_t *policy = policy_for_operation(operation);
    if (!peer || !admitted(message, policy, broker_idle)) {
        if (peer) xpc_session_cancel(peer);
        return;
    }
    spaces_codex_profile_bootstrap_projection_t projection = policy->claude
        ? spaces_observe_resolved_claude_code_provider_profile()
        : spaces_prepare_resolved_codex_provider_profile();
    if (!valid_projection(projection)) {
        xpc_session_cancel(peer);
        return;
    }
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (!reply) {
        xpc_session_cancel(peer);
        return;
    }
    uint8_t body[2] = {(uint8_t)projection.state, (uint8_t)projection.reason};
    xpc_dictionary_set_string(reply, "operation", policy->result);
    xpc_dictionary_set_data(reply, "body", body, sizeof(body));
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error) xpc_session_cancel(peer);
}

bool spaces_codex_profile_bootstrap_handles(const char *operation) {
    return policy_for_operation(operation) != NULL;
}

bool spaces_codex_profile_bootstrap_active(void) {
    return atomic_load_explicit(&profile_bootstrap_active, memory_order_acquire);
}

void spaces_codex_profile_bootstrap_handle(
    xpc_session_t peer, xpc_object_t message, bool broker_idle
) {
    atomic_store_explicit(&profile_bootstrap_active, true, memory_order_release);
    handle_inner(peer, message, broker_idle);
    atomic_store_explicit(&profile_bootstrap_active, false, memory_order_release);
}

static int32_t profile_client_exchange(
    xpc_session_t session, const profile_policy_t *policy,
    spaces_codex_profile_bootstrap_projection_t *projection
) {
    if (!session || !policy || !projection) return EX_USAGE;
    xpc_object_t request = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(request, "operation", policy->request);
    xpc_dictionary_set_string(request, "selector", policy->selector);
    dispatch_semaphore_t completed = dispatch_semaphore_create(0);
    __block int32_t result = EX_PROTOCOL;
    __block spaces_codex_profile_bootstrap_projection_t received = {0};
    xpc_session_send_message_with_reply_async(session, request,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error) result = EX_TEMPFAIL;
            else if (parse_reply(reply, policy, &received)) result = EX_OK;
            dispatch_semaphore_signal(completed);
        });
    xpc_release(request);
    if (dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)) != 0)
        return EX_TEMPFAIL;
    if (result == EX_OK) *projection = received;
    return result;
}

int32_t spaces_codex_profile_bootstrap_client_exchange(
    xpc_session_t session, spaces_codex_profile_bootstrap_projection_t *projection
) { return profile_client_exchange(session, &codex_policy, projection); }

int32_t spaces_claude_profile_observation_client_exchange(
    xpc_session_t session, spaces_codex_profile_bootstrap_projection_t *projection
) { return profile_client_exchange(session, &claude_policy, projection); }

#if DEBUG
bool spaces_codex_profile_bootstrap_request_valid_for_testing(xpc_object_t request) {
    return valid_request(request, &codex_policy);
}
bool spaces_codex_profile_bootstrap_admitted_for_testing(
    xpc_object_t request, bool broker_idle
) { return admitted(request, &codex_policy, broker_idle); }
bool spaces_codex_profile_bootstrap_parse_reply_for_testing(
    xpc_object_t reply, spaces_codex_profile_bootstrap_projection_t *projection
) { return parse_reply(reply, &codex_policy, projection); }
bool spaces_claude_profile_observation_request_valid_for_testing(xpc_object_t request) {
    return valid_request(request, &claude_policy);
}
bool spaces_claude_profile_observation_admitted_for_testing(
    xpc_object_t request, bool broker_idle
) { return admitted(request, &claude_policy, broker_idle); }
bool spaces_claude_profile_observation_parse_reply_for_testing(
    xpc_object_t reply, spaces_codex_profile_bootstrap_projection_t *projection
) { return parse_reply(reply, &claude_policy, projection); }
#endif

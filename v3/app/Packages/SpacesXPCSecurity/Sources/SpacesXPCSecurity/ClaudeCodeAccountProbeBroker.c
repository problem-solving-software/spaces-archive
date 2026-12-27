#include "ClaudeCodeAccountProbeBroker.h"
#include "EnrollmentBrokerCodec.h"

#include <errno.h>
#include <dispatch/dispatch.h>
#include <os/lock.h>
#include <stdlib.h>
#include <string.h>
#include <sysexits.h>
#include <unistd.h>

static bool exact_write_probe(int fd, const void *input, size_t length) {
    const uint8_t *bytes = input;
    while (length) {
        ssize_t count = write(fd, bytes, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        bytes += count; length -= (size_t)count;
    }
    return true;
}

bool spaces_claude_account_probe_parse_request(
    const void *body, size_t length, spaces_codex_enrollment_fields_t *fields
) {
    /* Status only: either the managed account or the existing local user's, exactly as named.
     * Login (operation 28) keeps the managed selector alone. */
    return spaces_enrollment_parse_provider_request(
        29, body, length, "anthropic.claude-code",
        "spaces.provider-state.claude-code.default.v1",
        "spaces.provider-state.claude-code.local-user.v1", NULL, fields);
}

bool spaces_claude_account_probe_parse_response(
    const void *body, size_t length, spaces_codex_enrollment_fields_t *fields
) {
    bool terminal = false, reaped = false;
    /* Operation 22 is the provider-neutral account-probe response grammar. */
    return spaces_codex_enrollment_parse_response(
        22, body, length, fields, &terminal, &reaped) && !terminal && !reaped
        && !fields->has_model_catalogue;
}

bool spaces_claude_account_probe_write_inner(
    int descriptor, const void *body, size_t length
) {
    if (length > SPACES_CODEX_ENROLLMENT_MAX_BODY || (length && !body)) return false;
    uint8_t header[6] = {0, SPACES_CLAUDE_ACCOUNT_PROBE_OPERATION,
        (uint8_t)(length >> 24), (uint8_t)(length >> 16),
        (uint8_t)(length >> 8), (uint8_t)length};
    return exact_write_probe(descriptor, header, sizeof(header))
        && (!length || exact_write_probe(descriptor, body, length));
}

int32_t spaces_claude_account_probe_client_exchange_impl(
    xpc_session_t session, const void *body, size_t body_length,
    void **reply_body, size_t *reply_body_length
) {
    spaces_codex_enrollment_fields_t request_fields;
    if (!session || !body || body_length == 0 || body_length > SPACES_CODEX_ENROLLMENT_MAX_BODY
        || !reply_body || !reply_body_length
        || !spaces_claude_account_probe_parse_request(body, body_length, &request_fields)) return EX_CONFIG;
    *reply_body = NULL; *reply_body_length = 0;
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", "spaces.worker.claude-code-account-probe.v1");
    xpc_dictionary_set_data(message, "body", body, body_length);
    dispatch_semaphore_t completed = dispatch_semaphore_create(0);
    __block int32_t result = EX_PROTOCOL; __block void *copy = NULL; __block size_t copy_length = 0;
    __block spaces_codex_enrollment_fields_t response_fields;
    __block bool finished = false;
    __block os_unfair_lock gate = OS_UNFAIR_LOCK_INIT;
    dispatch_retain(completed); // The callback retains its own completion signal across timeout.
    xpc_session_send_message_with_reply_async(session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
        os_unfair_lock_lock(&gate);
        if (finished) { os_unfair_lock_unlock(&gate); dispatch_semaphore_signal(completed); dispatch_release(completed); return; }
        if (!error && xpc_get_type(reply) == XPC_TYPE_DICTIONARY) {
            __block size_t count = 0; __block bool keys = true;
            xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
                (void)value; count++;
                if (strcmp(key, "operation") && strcmp(key, "body")) keys = false;
                return keys;
            });
            const char *route = xpc_dictionary_get_string(reply, "operation");
            xpc_object_t body_object = xpc_dictionary_get_value(reply, "body");
            size_t length = 0;
            const void *bytes = body_object && xpc_get_type(body_object) == XPC_TYPE_DATA
                ? xpc_data_get_bytes_ptr(body_object) : NULL;
            if (body_object && xpc_get_type(body_object) == XPC_TYPE_DATA) {
                length = xpc_data_get_length(body_object);
            }
            if (keys && count == 2 && route
                && !strcmp(route, "spaces.worker.claude-code-account-probe.v1")
                && body_object && xpc_get_type(body_object) == XPC_TYPE_DATA
                && length <= SPACES_CODEX_ENROLLMENT_MAX_BODY
                && (bytes || length == 0)
                && spaces_claude_account_probe_parse_response(bytes, length, &response_fields)) {
                copy = malloc(length ? length : 1);
                if (copy) { if (length) memcpy(copy, bytes, length); copy_length = length; result = EX_OK; }
            }
        }
        finished = true;
        os_unfair_lock_unlock(&gate);
        dispatch_semaphore_signal(completed);
        dispatch_release(completed);
    });
    xpc_release(message);
    if (dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)) != 0) {
        os_unfair_lock_lock(&gate);
        finished = true; free(copy); copy = NULL;
        os_unfair_lock_unlock(&gate);
        xpc_session_cancel(session); dispatch_release(completed); return EX_TEMPFAIL;
    }
    if (result == EX_OK) { *reply_body = copy; *reply_body_length = copy_length; }
    else free(copy);
    dispatch_release(completed);
    return result;
}

#if DEBUG
bool spaces_claude_account_probe_body_valid_for_testing(
    bool response, const void *body, size_t body_length
) {
    spaces_codex_enrollment_fields_t fields;
    return response
        ? spaces_claude_account_probe_parse_response(body, body_length, &fields)
        : spaces_claude_account_probe_parse_request(body, body_length, &fields);
}
/* -1 refused, 0 managed account source, 1 local-user account source. */
int32_t spaces_claude_account_probe_request_source_for_testing(
    const void *body, size_t body_length
) {
    spaces_codex_enrollment_fields_t fields;
    if (!spaces_claude_account_probe_parse_request(body, body_length, &fields)) return -1;
    return fields.local_account_source ? 1 : 0;
}
bool spaces_claude_account_probe_write_inner_for_testing(
    int descriptor, const void *body, size_t body_length
) { return spaces_claude_account_probe_write_inner(descriptor, body, body_length); }
#endif

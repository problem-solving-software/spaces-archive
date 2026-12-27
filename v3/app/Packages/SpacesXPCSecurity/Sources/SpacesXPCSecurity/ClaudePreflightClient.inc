static int32_t spaces_worker_validate_claude_code_preflight_reply(
    xpc_object_t reply, spaces_claude_code_preflight_evidence_t *evidence
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return EX_PROTOCOL;
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "evidence") != 0) keys_valid = false;
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    if (!keys_valid || status == NULL || operation == NULL
        || strcmp(operation, spaces_worker_claude_code_preflight_result_operation) != 0) {
        return EX_PROTOCOL;
    }
    if (strcmp(status, "unavailable") == 0) return count == 2 ? EX_UNAVAILABLE : EX_PROTOCOL;
    if (strcmp(status, "failure") == 0) return count == 2 ? EX_TEMPFAIL : EX_PROTOCOL;
    if (strcmp(status, "ok") != 0 || count != 3) return EX_PROTOCOL;
    size_t length = 0;
    const void *body = xpc_dictionary_get_data(reply, "evidence", &length);
    if (body == NULL || length != sizeof(*evidence)) return EX_PROTOCOL;
    memcpy(evidence, body, sizeof(*evidence));
    if (evidence->version[SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY - 1] != '\0'
        || evidence->report.cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH
        || evidence->report.modification_nanoseconds >= 1000000000) {
        memset(evidence, 0, sizeof(*evidence));
        return EX_PROTOCOL;
    }
    return EX_OK;
}

int32_t spaces_worker_broker_client_claude_code_preflight(
    spaces_worker_broker_client_t client,
    spaces_claude_code_preflight_evidence_t *evidence
) {
    if (client == NULL || evidence == NULL) return EX_USAGE;
    memset(evidence, 0, sizeof(*evidence));
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->exchange_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    if (client->closing || client->finishing
        || client->stage != SPACES_WORKER_IDLE || client->generation != 0) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    dispatch_semaphore_signal(client->state_lock);
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", spaces_worker_claude_code_preflight_operation);
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_PROTOCOL;
    __block spaces_claude_code_preflight_evidence_t received;
    memset(&received, 0, sizeof(received));
    xpc_session_send_message_with_reply_async(
        client->session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
            context->result = error == NULL
                ? spaces_worker_validate_claude_code_preflight_reply(reply, &received)
                : EX_UNAVAILABLE;
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        });
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
            context->completed, dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC)) == 0) {
        result = context->result;
        if (result == EX_OK) memcpy(evidence, &received, sizeof(*evidence));
    } else xpc_session_cancel(client->session);
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->exchange_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

int32_t spaces_worker_broker_client_codex_diagnostic_collect(
    spaces_worker_broker_client_t client, int artifact_fd,
    const void *transaction_nonce, size_t transaction_nonce_length,
    uint64_t compatibility_generation,
    spaces_codex_transaction_token_t *transaction_token
) {
    if (client == NULL || artifact_fd < 0 || transaction_nonce == NULL
        || transaction_nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || compatibility_generation == 0 || transaction_token == NULL
        || !spaces_codex_diagnostic_validate_artifact_fd(artifact_fd)) return EX_USAGE;
    memset(transaction_token, 0, sizeof(*transaction_token));
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->exchange_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool idle = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_IDLE && client->generation == 0;
    dispatch_semaphore_signal(client->state_lock);
    if (!idle) {
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    xpc_object_t message = xpc_dictionary_create_empty();
    spaces_codex_diagnostic_client_build_message(
        message, artifact_fd, transaction_nonce, transaction_nonce_length,
        compatibility_generation);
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
    __block spaces_codex_transaction_token_t received = {0};
    spaces_codex_transaction_token_t nonce_copy = {0};
    memcpy(nonce_copy.bytes, transaction_nonce, sizeof(nonce_copy.bytes));
    xpc_session_send_message_with_reply_async(client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            context->result = error == NULL
                && spaces_worker_validate_transaction_reply(
                    reply, SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE,
                    nonce_copy.bytes, sizeof(nonce_copy.bytes),
                    compatibility_generation, NULL, &received)
                ? EX_OK : EX_PROTOCOL;
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        });
    xpc_release(message);
    int32_t result = dispatch_semaphore_wait(context->completed,
        dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC)) == 0
        ? context->result : EX_TEMPFAIL;
    if (result == EX_OK) *transaction_token = received;
    else xpc_session_cancel(client->session);
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->exchange_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

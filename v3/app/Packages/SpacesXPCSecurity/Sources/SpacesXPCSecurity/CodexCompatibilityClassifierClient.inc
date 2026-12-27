static bool spaces_worker_validate_transaction_reply(
    xpc_object_t reply, const char *expected_operation,
    const void *expected_nonce, size_t expected_nonce_length,
    uint64_t expected_generation,
    const spaces_codex_transaction_token_t *expected_token,
    spaces_codex_transaction_token_t *received_token
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY
        || expected_operation == NULL || expected_nonce == NULL
        || expected_nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH) return false;
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t expected = NULL;
        if (strcmp(key, "status") == 0 || strcmp(key, "operation") == 0) {
            expected = XPC_TYPE_STRING;
        } else if (strcmp(key, "transaction_nonce") == 0
            || strcmp(key, "transaction_token") == 0) {
            expected = XPC_TYPE_DATA;
        } else if (strcmp(key, "generation") == 0) {
            expected = XPC_TYPE_UINT64;
        } else {
            valid = false;
        }
        valid = valid && value != NULL && xpc_get_type(value) == expected;
        return valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    size_t nonce_length = 0, token_length = 0;
    const void *nonce = xpc_dictionary_get_data(
        reply, "transaction_nonce", &nonce_length);
    const void *token = xpc_dictionary_get_data(
        reply, "transaction_token", &token_length);
    bool exact = valid && count == 5 && status != NULL && strcmp(status, "ok") == 0
        && operation != NULL && strcmp(operation, expected_operation) == 0
        && nonce != NULL && nonce_length == expected_nonce_length
        && memcmp(nonce, expected_nonce, expected_nonce_length) == 0
        && xpc_dictionary_get_uint64(reply, "generation") == expected_generation
        && token != NULL && token_length == SPACES_CODEX_TRANSACTION_TOKEN_LENGTH
        && (expected_token == NULL
            || memcmp(token, expected_token->bytes, token_length) == 0);
    if (exact && received_token != NULL) memcpy(received_token->bytes, token, token_length);
    return exact;
}

static int32_t spaces_worker_client_transaction_exchange(
    spaces_worker_broker_client_t client, xpc_object_t message,
    const char *expected_operation,
    const void *nonce, size_t nonce_length, uint64_t generation,
    const spaces_codex_transaction_token_t *token
) {
    if (client == NULL || message == NULL || token == NULL) return EX_USAGE;
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->exchange_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool usable = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_IDLE && client->generation == 0;
    dispatch_semaphore_signal(client->state_lock);
    if (!usable) {
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_PROTOCOL;
    spaces_codex_transaction_token_t nonce_copy = {0};
    memcpy(nonce_copy.bytes, nonce, sizeof(nonce_copy.bytes));
    xpc_session_send_message_with_reply_async(client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            context->result = error == NULL
                && spaces_worker_validate_transaction_reply(
                    reply, expected_operation, nonce_copy.bytes, sizeof(nonce_copy.bytes),
                    generation, token, NULL) ? EX_OK : EX_PROTOCOL;
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        });
    int32_t result = dispatch_semaphore_wait(context->completed,
        dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC)) == 0
        ? context->result : EX_TEMPFAIL;
    if (result != EX_OK) xpc_session_cancel(client->session);
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->exchange_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

int32_t spaces_worker_broker_client_codex_classifier(
    spaces_worker_broker_client_t client,
    int artifact_fd, int receipt_fd, int classification_fd,
    const void *transaction_nonce, size_t transaction_nonce_length,
    uint64_t compatibility_generation,
    const spaces_codex_transaction_token_t *transaction_token,
    const void *preparation_receipt_sha256, size_t preparation_receipt_sha256_length,
    const void *release_bindings_sha256, size_t release_bindings_sha256_length
) {
    if (client == NULL || artifact_fd < 0 || receipt_fd < 0 || classification_fd < 0
        || transaction_nonce == NULL
        || transaction_nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || compatibility_generation == 0 || transaction_token == NULL
        || preparation_receipt_sha256 == NULL
        || preparation_receipt_sha256_length != SPACES_CODEX_TRANSACTION_DIGEST_LENGTH
        || release_bindings_sha256 == NULL
        || release_bindings_sha256_length != SPACES_CODEX_TRANSACTION_DIGEST_LENGTH) return EX_USAGE;
    xpc_object_t message = xpc_dictionary_create_empty();
    spaces_codex_classifier_client_build_message(
        message, artifact_fd, receipt_fd, classification_fd,
        transaction_nonce, transaction_nonce_length, compatibility_generation,
        transaction_token->bytes, sizeof(transaction_token->bytes),
        preparation_receipt_sha256, preparation_receipt_sha256_length,
        release_bindings_sha256, release_bindings_sha256_length);
    int32_t result = spaces_worker_client_transaction_exchange(
        client, message, SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE,
        transaction_nonce, transaction_nonce_length, compatibility_generation,
        transaction_token);
    xpc_release(message);
    return result;
}

int32_t spaces_worker_broker_client_codex_diagnostic_finalize(
    spaces_worker_broker_client_t client,
    const void *transaction_nonce, size_t transaction_nonce_length,
    uint64_t compatibility_generation,
    const spaces_codex_transaction_token_t *transaction_token,
    bool publication_succeeded, bool rollback_proven
) {
    if (client == NULL || transaction_nonce == NULL
        || transaction_nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || compatibility_generation == 0 || transaction_token == NULL
        || publication_succeeded == rollback_proven) return EX_USAGE;
    xpc_object_t message = xpc_dictionary_create_empty();
    spaces_codex_finalize_client_build_message(
        message, transaction_nonce, transaction_nonce_length,
        compatibility_generation, transaction_token->bytes,
        sizeof(transaction_token->bytes), publication_succeeded, rollback_proven);
    int32_t result = spaces_worker_client_transaction_exchange(
        client, message, SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE,
        transaction_nonce, transaction_nonce_length, compatibility_generation,
        transaction_token);
    xpc_release(message);
    return result;
}

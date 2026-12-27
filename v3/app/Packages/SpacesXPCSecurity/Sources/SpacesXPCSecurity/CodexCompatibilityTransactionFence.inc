static bool spaces_worker_transaction_is_active(spaces_worker_generation_t *generation) {
    if (generation == NULL) return true;
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    bool active = generation->diagnostic_transaction_fence.state
        != SPACES_CODEX_TRANSACTION_IDLE;
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
    return active;
}

static bool spaces_worker_transaction_rejects_route(
    spaces_worker_generation_t *generation, const char *operation
) {
    if (!spaces_worker_transaction_is_active(generation)) return false;
    return operation == NULL
        || (strcmp(operation, SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE) != 0
            && strcmp(operation, SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE) != 0);
}

static void spaces_worker_transaction_peer_died(
    spaces_worker_generation_t *generation, xpc_session_t peer
) {
    if (generation == NULL || peer == NULL) return;
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    spaces_codex_transaction_peer_died(
        &generation->diagnostic_transaction_fence, (uintptr_t)peer);
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
}

static bool spaces_worker_transaction_credentials_from_message(
    xpc_object_t message, uintptr_t peer,
    spaces_codex_transaction_credentials_t *credentials
) {
    if (message == NULL || credentials == NULL || peer == 0) return false;
    size_t nonce_length = 0, token_length = 0;
    const void *nonce = xpc_dictionary_get_data(
        message, "transaction_nonce", &nonce_length);
    const void *token = xpc_dictionary_get_data(
        message, "transaction_token", &token_length);
    uint64_t generation = xpc_dictionary_get_uint64(message, "generation");
    if (nonce == NULL || nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || token == NULL || token_length != SPACES_CODEX_TRANSACTION_TOKEN_LENGTH
        || generation == 0) return false;
    memset(credentials, 0, sizeof(*credentials));
    memcpy(credentials->nonce, nonce, sizeof(credentials->nonce));
    memcpy(credentials->token, token, sizeof(credentials->token));
    credentials->generation = generation;
    credentials->authenticated_peer = peer;
    return true;
}

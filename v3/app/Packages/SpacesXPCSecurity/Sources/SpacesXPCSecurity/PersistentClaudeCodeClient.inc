static int32_t spaces_worker_broker_client_start_persistent(
    spaces_worker_broker_client_t client,
    const spaces_worker_persistent_provider_t *provider,
    uint64_t generation, const void *body, size_t body_length,
    const char *worker_ref, const char *host_signing_algorithm,
    const void *host_public_key, size_t host_public_key_length,
    const char *provider_state_ref,
    const spaces_codex_sealed_identity_t *identity,
    void **reply_body, size_t *reply_body_length
) {
    if (provider == NULL || identity == NULL
        || identity->cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) return EX_USAGE;
    if (provider_state_ref == NULL
        || strcmp(provider_state_ref, provider->state_ref) != 0) return EX_PROTOCOL;
    return spaces_worker_broker_client_exchange_internal(
        client, provider->start_operation, generation, 1, body, body_length,
        worker_ref, host_signing_algorithm, host_public_key, host_public_key_length,
        provider_state_ref, identity, reply_body, reply_body_length);
}

int32_t spaces_worker_broker_client_start_persistent_claude_code(
    spaces_worker_broker_client_t client, uint64_t generation,
    const void *body, size_t body_length, const char *worker_ref,
    const char *host_signing_algorithm, const void *host_public_key,
    size_t host_public_key_length, const char *provider_state_ref,
    const spaces_claude_code_sealed_identity_t *identity,
    void **reply_body, size_t *reply_body_length
) {
    return spaces_worker_broker_client_start_persistent(
        client, &spaces_worker_persistent_claude_code, generation, body, body_length,
        worker_ref, host_signing_algorithm, host_public_key, host_public_key_length,
        provider_state_ref, identity, reply_body, reply_body_length);
}

int32_t spaces_worker_broker_client_start_persistent_codex(
    spaces_worker_broker_client_t client, uint64_t generation,
    const void *body, size_t body_length, const char *worker_ref,
    const char *host_signing_algorithm, const void *host_public_key,
    size_t host_public_key_length, const char *provider_state_ref,
    const spaces_codex_sealed_identity_t *identity,
    void **reply_body, size_t *reply_body_length
) {
    const spaces_worker_persistent_provider_t *provider =
        spaces_worker_persistent_provider_for_selector(
            provider_state_ref,
            provider_state_ref != NULL && strcmp(
                provider_state_ref, spaces_codex_local_user_provider_state_ref) == 0);
    return spaces_worker_broker_client_start_persistent(
        client, provider, generation, body, body_length,
        worker_ref, host_signing_algorithm, host_public_key, host_public_key_length,
        provider_state_ref, identity, reply_body, reply_body_length);
}

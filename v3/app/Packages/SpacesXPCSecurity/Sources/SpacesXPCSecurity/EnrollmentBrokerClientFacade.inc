int32_t spaces_worker_broker_client_codex_enrollment_exchange(
    spaces_worker_broker_client_t client, uint16_t operation, const void *body,
    size_t body_length, void **reply_body, size_t *reply_body_length) {
    return client ? spaces_codex_enrollment_client_exchange_impl(
        client->session, operation, body, body_length, reply_body, reply_body_length
    ) : EX_CONFIG;
}

int32_t spaces_worker_broker_client_claude_account_probe_exchange(
    spaces_worker_broker_client_t client, const void *body, size_t body_length,
    void **reply_body, size_t *reply_body_length) {
    return client ? spaces_claude_account_probe_client_exchange_impl(
        client->session, body, body_length, reply_body, reply_body_length
    ) : EX_CONFIG;
}

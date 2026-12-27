int32_t spaces_worker_broker_client_prepare_codex_profile(
    spaces_worker_broker_client_t client, spaces_codex_profile_bootstrap_projection_t *projection
) { return spaces_codex_profile_bootstrap_client_exchange(client?client->session:NULL,projection); }

int32_t spaces_worker_broker_client_observe_claude_profile(
    spaces_worker_broker_client_t client, spaces_codex_profile_bootstrap_projection_t *projection
) { return spaces_claude_profile_observation_client_exchange(client?client->session:NULL,projection); }

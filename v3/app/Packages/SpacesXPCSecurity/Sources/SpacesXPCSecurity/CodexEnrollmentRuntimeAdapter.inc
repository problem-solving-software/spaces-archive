// Private resolver; public and private profile-state enum aliases remain separate.
bool spaces_resolve_claude_code_provider_profile(bool create, char **home, char **temporary);

static void spaces_codex_cleanup_profile_destroy(spaces_codex_cleanup_profile_t *profile);

static bool spaces_worker_spawn_codex_enrollment(
    void *context, uint64_t worker_generation, const char *mode,
    const spaces_codex_sealed_identity_t *identity,
    spaces_codex_enrollment_child_t *result
) {
    const char *runtime_executable = context;
    if (runtime_executable == NULL || result == NULL || identity == NULL
        || (strcmp(mode, "--codex-enrollment") != 0
            && strcmp(mode, "--codex-account-probe") != 0
            && strcmp(mode, "--claude-code-account-probe") != 0
            && strcmp(mode, "--claude-code-local-account-probe") != 0
            && strcmp(mode, "--claude-code-enrollment") != 0)) return false;
    const bool claude = strcmp(mode, "--claude-code-account-probe") == 0
        || strcmp(mode, "--claude-code-local-account-probe") == 0
        || strcmp(mode, "--claude-code-enrollment") == 0;
    /* The local-user lane still runs under the Spaces-owned managed profile: it supplies only the
     * validated temporary directory and the Worker's own selector environment. The account it
     * reads comes from the effective-uid record inside the verified launch, never from here. */
    const bool local_account = strcmp(mode, "--claude-code-local-account-probe") == 0;
    spaces_codex_cleanup_profile_t profile = {
        .descriptor = claude ? &spaces_claude_code_profile_descriptor : &spaces_codex_profile_descriptor,
        .selector = local_account ? spaces_claude_code_local_user_provider_state_ref
            : claude ? spaces_claude_code_provider_state_ref : spaces_codex_provider_state_ref,
    };
    bool create_profile = strcmp(mode, "--codex-enrollment") == 0
        || strcmp(mode, "--claude-code-enrollment") == 0;
    bool resolved = claude
        ? spaces_resolve_claude_code_provider_profile(create_profile, &profile.provider_home, &profile.temporary_directory)
        : spaces_resolve_codex_provider_profile(create_profile, &profile.provider_home, &profile.temporary_directory);
    if (!resolved) return false;
    const uint8_t public_key[32] = {0};
    spaces_worker_child_t child = spaces_worker_child_empty();
    bool spawned = spaces_worker_spawn(
        &child, worker_generation, runtime_executable,
        "wrk_00000000-0000-7000-8000-000000000000", "ed25519",
        public_key, sizeof(public_key), &profile, identity, mode
    );
    spaces_codex_cleanup_profile_destroy(&profile);
    if (!spawned) return false;
    *result = (spaces_codex_enrollment_child_t){
        .generation = worker_generation,
        .child = child.child,
        .input_descriptor = child.input_descriptor,
        .output_descriptor = child.output_descriptor,
        .control_input_descriptor = child.control_input_descriptor,
        .control_output_descriptor = child.control_output_descriptor,
    };
    return true;
}

static bool spaces_worker_reap_codex_enrollment(
    void *context, spaces_codex_enrollment_child_t *child
) {
    (void)context;
    if (child == NULL) return false;
    spaces_worker_child_t owned = {
        .child = child->child,
        .input_descriptor = child->input_descriptor,
        .output_descriptor = child->output_descriptor,
        .control_input_descriptor = child->control_input_descriptor,
        .control_output_descriptor = child->control_output_descriptor,
    };
    bool absent = spaces_worker_child_discard(&owned, child->generation);
    *child = (spaces_codex_enrollment_child_t){
        .generation = 0, .child = 0, .input_descriptor = -1, .output_descriptor = -1,
        .control_input_descriptor = -1, .control_output_descriptor = -1,
    };
    return absent;
}

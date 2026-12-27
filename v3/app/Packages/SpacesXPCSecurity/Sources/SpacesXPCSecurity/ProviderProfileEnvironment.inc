static bool spaces_provider_profile_environment_build(
    const spaces_provider_profile_t *profile, bool cleanup,
    char **state_environment, char **home_environment, char **temporary_environment
) {
    if (!profile || !profile->descriptor || !profile->provider_home
        || !profile->temporary_directory || !profile->selector
        || !state_environment || !home_environment || !temporary_environment) return false;
    const bool codex = strcmp(profile->selector, spaces_codex_provider_state_ref) == 0
        || strcmp(profile->selector, spaces_codex_local_user_provider_state_ref) == 0;
    const bool claude = strcmp(profile->selector, spaces_claude_code_provider_state_ref) == 0
        /* The local-user account source uses the same Claude Worker environment names; only the
         * selector value differs, so the Worker learns which account the probe was asked for. */
        || strcmp(profile->selector, spaces_claude_code_local_user_provider_state_ref) == 0;
    if (!codex && !claude) return false;
    const char *state_name = codex ? "SPACES_CODEX_PROVIDER_STATE_REF" : "SPACES_CLAUDE_CODE_PROVIDER_STATE_REF";
    const char *home_name = codex ? "SPACES_CODEX_PROVIDER_HOME" : "SPACES_CLAUDE_CODE_PROVIDER_HOME";
    const char *tmp_name = cleanup ? "TMPDIR" : (codex ? "SPACES_CODEX_PROVIDER_TMPDIR" : "SPACES_CLAUDE_CODE_PROVIDER_TMPDIR");
    if (asprintf(state_environment, "%s=%s", state_name, profile->selector) < 0
        || asprintf(home_environment, "%s=%s", home_name, profile->provider_home) < 0
        || asprintf(temporary_environment, "%s=%s", tmp_name, profile->temporary_directory) < 0) {
        free(*state_environment); free(*home_environment); free(*temporary_environment);
        *state_environment = NULL; *home_environment = NULL; *temporary_environment = NULL;
        return false;
    }
    return true;
}

#if DEBUG
bool spaces_provider_profile_environment_build_for_testing(
    const char *selector, const char *provider_home, const char *temporary_directory,
    bool cleanup, char **state_environment, char **home_environment,
    char **temporary_environment) {
    /* The local-user account source shares the managed Claude profile descriptor: the Spaces-owned
     * layout is identical and only the account the probe reads differs. */
    const spaces_provider_profile_descriptor_t *descriptor =
        selector && (strcmp(selector, spaces_codex_provider_state_ref) == 0
            || strcmp(selector, spaces_codex_local_user_provider_state_ref) == 0)
        ? &spaces_codex_profile_descriptor
        : selector && (strcmp(selector, spaces_claude_code_provider_state_ref) == 0
            || strcmp(selector, spaces_claude_code_local_user_provider_state_ref) == 0)
        ? &spaces_claude_code_profile_descriptor : NULL;
    spaces_provider_profile_t profile = {
        descriptor, (char *)provider_home, (char *)temporary_directory, selector,
    };
    return spaces_provider_profile_environment_build(
        &profile, cleanup, state_environment, home_environment, temporary_environment);
}
#endif

#define SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT 6

int32_t spaces_validate_claude_code_provider_profile_layout(
    const char *, const char *
);

typedef struct {
    const char *start_operation;
    const char *unavailable_operation;
    const char *state_ref;
    const spaces_provider_profile_descriptor_t *descriptor;
    const char *xpc_keys[SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT];
    const char *seal_environment_prefix;
    bool provider_governed;
    bool (*resolve_profile)(spaces_provider_profile_t *);
    bool (*identity_still_current)(const spaces_codex_sealed_identity_t *);
    bool (*live_profile_is_safe)(const char *, const char *);
    bool (*executable_is_safe)(void);
} spaces_worker_persistent_provider_t;

static bool spaces_resolve_codex_cleanup_profile(spaces_codex_cleanup_profile_t *);

static bool spaces_resolve_codex_local_user_profile(spaces_provider_profile_t *profile) {
    if (profile == NULL) return false;
    memset(profile, 0, sizeof(*profile));
    char *configuration = NULL;
    if (spaces_resolve_local_provider_runtime_profile(
            spaces_codex_local_user_provider_state_ref, &configuration,
            &profile->temporary_directory) != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY
        || configuration == NULL || profile->temporary_directory == NULL) goto fail;
    const char suffix[] = "/.codex";
    size_t length = strlen(configuration), suffix_length = sizeof(suffix) - 1;
    if (length <= suffix_length
        || strcmp(configuration + length - suffix_length, suffix) != 0) goto fail;
    configuration[length - suffix_length] = '\0';
    profile->provider_home = configuration;
    profile->descriptor = &spaces_codex_profile_descriptor;
    profile->selector = spaces_codex_local_user_provider_state_ref;
    return true;
fail:
    free(configuration);
    free(profile->temporary_directory);
    memset(profile, 0, sizeof(*profile));
    return false;
}

static bool spaces_codex_local_user_profile_is_safe(
    const char *home, const char *temporary_directory
) {
    spaces_provider_profile_t current = {0};
    bool valid = spaces_resolve_codex_local_user_profile(&current)
        && strcmp(current.provider_home, home) == 0
        && strcmp(current.temporary_directory, temporary_directory) == 0;
    free(current.provider_home);
    free(current.temporary_directory);
    return valid;
}

static bool spaces_worker_claude_code_sealed_identity_still_current(
    const spaces_codex_sealed_identity_t *identity
) {
    if (identity == NULL
        || identity->cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) return false;
    spaces_codex_executable_report_t current;
    if (!spaces_claude_code_installed_image_validate(&current)) return false;
    return current.cdhash_length == SPACES_CODEX_REPORT_CDHASH_LENGTH
        && memcmp(current.cdhash, identity->cdhash,
                  SPACES_CODEX_REPORT_CDHASH_LENGTH) == 0
        && current.device == identity->device && current.inode == identity->inode
        && current.size == identity->size
        && current.modification_seconds == identity->modification_seconds
        && current.modification_nanoseconds == identity->modification_nanoseconds;
}

static bool spaces_claude_code_live_profile_is_safe(
    const char *home, const char *temporary_directory
) {
    return spaces_validate_claude_code_provider_profile_layout(
        home, temporary_directory) == EX_OK;
}

static bool spaces_claude_code_executable_is_safe_for_spawn(void) {
    spaces_codex_executable_report_t report;
    return spaces_claude_code_installed_image_validate(&report);
}

static bool spaces_resolve_claude_code_cleanup_profile(
    spaces_provider_profile_t *profile
) {
    if (profile == NULL) return false;
    memset(profile, 0, sizeof(*profile));
    if (!spaces_resolve_claude_code_provider_profile(
            false, &profile->provider_home, &profile->temporary_directory)) return false;
    profile->descriptor = &spaces_claude_code_profile_descriptor;
    profile->selector = spaces_claude_code_profile_descriptor.selector;
    if (spaces_claude_code_live_profile_is_safe(
            profile->provider_home, profile->temporary_directory)
        && spaces_claude_code_executable_is_safe_for_spawn()) return true;
    free(profile->provider_home);
    free(profile->temporary_directory);
    memset(profile, 0, sizeof(*profile));
    return false;
}

static const spaces_worker_persistent_provider_t spaces_worker_persistent_codex = {
    .start_operation = "spaces.worker.start-persistent-codex.v1",
    .unavailable_operation = "spaces.worker.start-persistent-codex-unavailable.v1",
    .state_ref = "spaces.provider-state.codex.default.v1",
    .descriptor = &spaces_codex_profile_descriptor,
    .xpc_keys = {"codex_cdhash", "codex_device", "codex_inode", "codex_size",
                 "codex_modification_seconds", "codex_modification_nanoseconds"},
    .seal_environment_prefix = "SPACES_CODEX_SEALED_",
    .resolve_profile = spaces_resolve_codex_cleanup_profile,
    .identity_still_current = spaces_worker_sealed_identity_still_current,
    .live_profile_is_safe = spaces_codex_live_profile_is_safe,
    .executable_is_safe = spaces_codex_executable_is_safe_for_spawn,
};

static const spaces_worker_persistent_provider_t spaces_worker_persistent_codex_local_user = {
    .start_operation = "spaces.worker.start-persistent-codex.v1",
    .unavailable_operation = "spaces.worker.start-persistent-codex-unavailable.v1",
    .state_ref = "spaces.provider-state.codex.local-user.v1",
    .descriptor = &spaces_codex_profile_descriptor,
    .xpc_keys = {"codex_cdhash", "codex_device", "codex_inode", "codex_size",
                 "codex_modification_seconds", "codex_modification_nanoseconds"},
    .seal_environment_prefix = "SPACES_CODEX_SEALED_",
    .provider_governed = true,
    .resolve_profile = spaces_resolve_codex_local_user_profile,
    .identity_still_current = spaces_worker_sealed_identity_still_current,
    .live_profile_is_safe = spaces_codex_local_user_profile_is_safe,
    .executable_is_safe = spaces_codex_executable_is_safe_for_spawn,
};

static const spaces_worker_persistent_provider_t spaces_worker_persistent_codex_observer = {
    .start_operation = "spaces.worker.start-codex-app-server-observer.v1",
    .unavailable_operation = "spaces.worker.codex-app-server-observer-unavailable.v1",
    .state_ref = "spaces.provider-state.codex.local-user.v1",
    .descriptor = &spaces_codex_profile_descriptor,
    .xpc_keys = {"codex_cdhash", "codex_device", "codex_inode", "codex_size",
                 "codex_modification_seconds", "codex_modification_nanoseconds"},
    .seal_environment_prefix = "SPACES_CODEX_SEALED_",
    .provider_governed = true,
    .resolve_profile = spaces_resolve_codex_local_user_profile,
    .identity_still_current = spaces_worker_sealed_identity_still_current,
    .live_profile_is_safe = spaces_codex_local_user_profile_is_safe,
    .executable_is_safe = spaces_codex_executable_is_safe_for_spawn,
};

static const spaces_worker_persistent_provider_t spaces_worker_persistent_claude_code = {
    .start_operation = "spaces.worker.start-persistent-claude-code.v1",
    .unavailable_operation =
        "spaces.worker.start-persistent-claude-code-unavailable.v1",
    .state_ref = "spaces.provider-state.claude-code.default.v1",
    .descriptor = &spaces_claude_code_profile_descriptor,
    .xpc_keys = {"claude_code_cdhash", "claude_code_device", "claude_code_inode",
                 "claude_code_size", "claude_code_modification_seconds",
                 "claude_code_modification_nanoseconds"},
    .seal_environment_prefix = "SPACES_CLAUDE_CODE_SEALED_",
    .resolve_profile = spaces_resolve_claude_code_cleanup_profile,
    .identity_still_current = spaces_worker_claude_code_sealed_identity_still_current,
    .live_profile_is_safe = spaces_claude_code_live_profile_is_safe,
    .executable_is_safe = spaces_claude_code_executable_is_safe_for_spawn,
};

static const spaces_worker_persistent_provider_t *
spaces_worker_persistent_provider_for_selector(
    const char *selector, bool provider_governed);

static const spaces_worker_persistent_provider_t *
spaces_worker_persistent_provider_for_operation(
    const char *operation, const char *selector, bool provider_governed
) {
    if (operation == NULL) return NULL;
    if (strcmp(operation, spaces_worker_persistent_codex.start_operation) == 0) {
        if (!provider_governed && selector != NULL
            && strcmp(selector, spaces_worker_persistent_codex.state_ref) == 0)
            return &spaces_worker_persistent_codex;
        if (provider_governed && selector != NULL
            && strcmp(selector, spaces_worker_persistent_codex_local_user.state_ref) == 0)
            return &spaces_worker_persistent_codex_local_user;
        return NULL;
    }
    if (strcmp(operation, spaces_worker_persistent_claude_code.start_operation) == 0)
        return &spaces_worker_persistent_claude_code;
    return NULL;
}

static const spaces_worker_persistent_provider_t *
spaces_worker_persistent_provider_for_selector(
    const char *selector, bool provider_governed
) {
    if (selector == NULL) return NULL;
    if (!provider_governed && strcmp(selector, spaces_worker_persistent_codex.state_ref) == 0)
        return &spaces_worker_persistent_codex;
    if (provider_governed
        && strcmp(selector, spaces_worker_persistent_codex_local_user.state_ref) == 0)
        return &spaces_worker_persistent_codex_local_user;
    if (strcmp(selector, spaces_worker_persistent_claude_code.state_ref) == 0)
        return &spaces_worker_persistent_claude_code;
    return NULL;
}

/* Seal-variable naming only, for the Claude probe lanes. Deliberately separate from the selector
 * lookup above: that one gates persistent execution admission, and the local-user account source
 * must never reach it. This answers "whose SPACES_*_SEALED_ names does this lane use", nothing
 * more — the Claude image and its seal are identical for both account sources. */
static const spaces_worker_persistent_provider_t *
spaces_worker_probe_lane_provider_for_selector(const char *selector) {
    const spaces_worker_persistent_provider_t *persistent =
        spaces_worker_persistent_provider_for_selector(selector, false);
    if (persistent != NULL) return persistent;
    if (selector != NULL
        && strcmp(selector, spaces_claude_code_local_user_provider_state_ref) == 0) {
        return &spaces_worker_persistent_claude_code;
    }
    return NULL;
}

static void spaces_worker_provider_seal_environment_destroy(char **entries) {
    for (size_t index = 0; index < SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT; index += 1) {
        free(entries[index]);
        entries[index] = NULL;
    }
}

static bool spaces_worker_provider_seal_environment_build(
    const spaces_worker_persistent_provider_t *provider,
    const spaces_codex_sealed_identity_t *identity,
    char **entries
) {
    for (size_t index = 0; index < SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT; index += 1)
        entries[index] = NULL;
    if (provider == NULL || identity == NULL
        || identity->cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) return false;
    char *cdhash_hex = spaces_worker_hex(identity->cdhash,
                                         SPACES_CODEX_REPORT_CDHASH_LENGTH);
    if (cdhash_hex == NULL) return false;
    const char *prefix = provider->seal_environment_prefix;
    bool built = asprintf(&entries[0], "%sCDHASH_HEX=%s", prefix, cdhash_hex) >= 0
        && asprintf(&entries[1], "%sDEVICE=%llu", prefix,
                    (unsigned long long)identity->device) >= 0
        && asprintf(&entries[2], "%sINODE=%llu", prefix,
                    (unsigned long long)identity->inode) >= 0
        && asprintf(&entries[3], "%sSIZE=%llu", prefix,
                    (unsigned long long)identity->size) >= 0
        && asprintf(&entries[4], "%sMTIME_SECONDS=%llu", prefix,
                    (unsigned long long)identity->modification_seconds) >= 0
        && asprintf(&entries[5], "%sMTIME_NANOSECONDS=%llu", prefix,
                    (unsigned long long)identity->modification_nanoseconds) >= 0;
    free(cdhash_hex);
    if (!built) spaces_worker_provider_seal_environment_destroy(entries);
    return built;
}

// Compatibility names retained for the frozen Codex discovery path. Both delegate to the same
// provider-parameterized renderer, preserving every operation-17 environment byte.
#define SPACES_CODEX_SEAL_ENVIRONMENT_COUNT SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT
static bool spaces_codex_seal_environment_build(
    const spaces_codex_sealed_identity_t *identity, char **entries
) {
    return spaces_worker_provider_seal_environment_build(
        &spaces_worker_persistent_codex, identity, entries);
}
static void spaces_codex_seal_environment_destroy(char **entries) {
    spaces_worker_provider_seal_environment_destroy(entries);
}

static bool spaces_worker_persistent_profile_still_valid(
    const spaces_provider_profile_t *profile,
    const spaces_codex_sealed_identity_t *identity
) {
    const spaces_worker_persistent_provider_t *provider = profile == NULL
        ? NULL : spaces_worker_persistent_provider_for_selector(
            profile->selector,
            strcmp(profile->selector, spaces_codex_local_user_provider_state_ref) == 0);
    return provider != NULL
        && provider->live_profile_is_safe(
            profile->provider_home, profile->temporary_directory)
        && provider->executable_is_safe()
        && provider->identity_still_current(identity);
}

static void spaces_worker_send_persistent_unavailable(
    xpc_session_t peer, xpc_object_t message,
    const spaces_worker_persistent_provider_t *provider
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) { xpc_session_cancel(peer); return; }
    xpc_dictionary_set_string(reply, "status", "unavailable");
    xpc_dictionary_set_string(reply, "operation", provider->unavailable_operation);
    xpc_dictionary_set_bool(reply, "identity_current", false);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

static bool spaces_worker_reply_is_persistent_unavailable(
    xpc_object_t reply, const spaces_worker_persistent_provider_t *provider
) {
    if (reply == NULL || provider == NULL
        || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t expected = strcmp(key, "identity_current") == 0 ? XPC_TYPE_BOOL
            : (strcmp(key, "status") == 0 || strcmp(key, "operation") == 0)
                ? XPC_TYPE_STRING : NULL;
        if (expected == NULL || value == NULL || xpc_get_type(value) != expected)
            keys_valid = false;
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    return keys_valid && count == 3 && status != NULL
        && strcmp(status, "unavailable") == 0 && operation != NULL
        && strcmp(operation, provider->unavailable_operation) == 0
        && !xpc_dictionary_get_bool(reply, "identity_current");
}

#if DEBUG
bool spaces_worker_provider_seal_environment_build_for_testing(
    const char *selector, const spaces_codex_sealed_identity_t *identity, char *out[6]
) {
    return spaces_worker_provider_seal_environment_build(
        spaces_worker_persistent_provider_for_selector(selector, false), identity, out);
}

int32_t spaces_worker_persistent_codex_selection_for_testing(
    const char *selector, bool provider_governed
) {
    const spaces_worker_persistent_provider_t *provider =
        spaces_worker_persistent_provider_for_selector(selector, provider_governed);
    if (provider == &spaces_worker_persistent_codex) return 1;
    if (provider == &spaces_worker_persistent_codex_local_user) return 2;
    return 0;
}

int32_t spaces_worker_provider_cleanup_selection_for_testing(const char *selector) {
    const spaces_worker_persistent_provider_t *provider =
        spaces_worker_persistent_provider_for_selector(
            selector,
            selector != NULL
                && strcmp(selector, spaces_codex_local_user_provider_state_ref) == 0);
    if (provider == &spaces_worker_persistent_codex) return 1;
    if (provider == &spaces_worker_persistent_codex_local_user) return 2;
    return 0;
}

bool spaces_worker_codex_observer_selection_for_testing(
    const char *operation, const char *selector, bool provider_governed
) {
    return operation != NULL && selector != NULL && provider_governed
        && strcmp(operation, spaces_worker_persistent_codex_observer.start_operation) == 0
        && strcmp(selector, spaces_worker_persistent_codex_observer.state_ref) == 0;
}

bool spaces_worker_reply_is_persistent_claude_code_unavailable_for_testing(
    xpc_object_t reply
) {
    return spaces_worker_reply_is_persistent_unavailable(
        reply, &spaces_worker_persistent_claude_code);
}

xpc_object_t spaces_worker_make_persistent_claude_code_unavailable_reply_for_testing(void) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(reply, "status", "unavailable");
    xpc_dictionary_set_string(reply, "operation",
                              spaces_worker_persistent_claude_code.unavailable_operation);
    xpc_dictionary_set_bool(reply, "identity_current", false);
    return reply;
}
#endif

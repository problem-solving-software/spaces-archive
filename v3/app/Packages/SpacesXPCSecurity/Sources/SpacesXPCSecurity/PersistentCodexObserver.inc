#define SPACES_CODEX_OBSERVER_TOKEN_BYTES 32

typedef struct {
    dispatch_queue_t queue;
    char *runtime_executable;
    char *source_uid;
    uint8_t source_token[SPACES_CODEX_OBSERVER_TOKEN_BYTES];
    pid_t child;
    bool enabled;
} spaces_codex_observer_supervisor_t;

static void spaces_codex_observer_clear(void *bytes, size_t length) {
    volatile uint8_t *cursor = bytes;
    while (length-- > 0) *cursor++ = 0;
}

static bool spaces_codex_observer_source_uid_valid(const char *value) {
    if (value == NULL || strlen(value) != 36 || strncmp(value, "obr_", 4) != 0) return false;
    for (size_t index = 4; index < 36; index += 1) {
        char byte = value[index];
        if (!((byte >= '0' && byte <= '9') || (byte >= 'a' && byte <= 'f'))) return false;
    }
    return value[16] == '7' && strchr("89ab", value[20]) != NULL;
}

static bool spaces_codex_observer_exact_keys(xpc_object_t message) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t expected = NULL;
        if (strcmp(key, "operation") == 0 || strcmp(key, "provider_state_ref") == 0
            || strcmp(key, "source_uid") == 0) expected = XPC_TYPE_STRING;
        else if (strcmp(key, "enabled") == 0 || strcmp(key, "provider_governed") == 0)
            expected = XPC_TYPE_BOOL;
        else if (strcmp(key, "source_token") == 0) expected = XPC_TYPE_DATA;
        else valid = false;
        if (expected != NULL && xpc_get_type(value) != expected) valid = false;
        return valid;
    });
    return valid && count == 6;
}

static void spaces_codex_observer_stop_locked(spaces_codex_observer_supervisor_t *state) {
    state->enabled = false;
    if (state->child > 0) {
        (void)spaces_worker_settle_process_group(state->child, false, 0);
        state->child = 0;
    }
    free(state->source_uid); state->source_uid = NULL;
    spaces_codex_observer_clear(state->source_token, sizeof(state->source_token));
}

static bool spaces_codex_observer_spawn_locked(spaces_codex_observer_supervisor_t *state) {
    spaces_provider_profile_t profile = {0};
    spaces_codex_executable_report_t report;
    memset(&report, 0, sizeof(report));
    if (!state->enabled || state->source_uid == NULL
        || !spaces_resolve_codex_local_user_profile(&profile)
        || !spaces_codex_executable_report(&report)) {
        free(profile.provider_home); free(profile.temporary_directory); return false;
    }
    spaces_codex_sealed_identity_t identity = {
        .cdhash_length = report.cdhash_length, .device = report.device,
        .inode = report.inode, .size = report.size,
        .modification_seconds = report.modification_seconds,
        .modification_nanoseconds = report.modification_nanoseconds,
    };
    memcpy(identity.cdhash, report.cdhash, sizeof(identity.cdhash));
    char *provider_state = NULL, *provider_home = NULL, *temporary = NULL;
    char *source_uid = NULL, *source_token = NULL;
    char *seal[SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT] = {NULL};
    char *token_hex = spaces_worker_hex(state->source_token, sizeof(state->source_token));
    bool environment_valid = token_hex != NULL
        && spaces_provider_profile_environment_build(
            &profile, false, &provider_state, &provider_home, &temporary)
        && spaces_worker_provider_seal_environment_build(
            &spaces_worker_persistent_codex_observer, &identity, seal)
        && asprintf(&source_uid, "SPACES_OBSERVATION_SOURCE_UID=%s", state->source_uid) >= 0
        && asprintf(&source_token, "SPACES_OBSERVATION_SOURCE_TOKEN_HEX=%s", token_hex) >= 0;
    free(token_hex); free(profile.provider_home); free(profile.temporary_directory);
    if (!environment_valid) goto cleanup;
    char *environment[13] = {provider_state, provider_home, temporary,
        source_uid, source_token, seal[0], seal[1], seal[2], seal[3], seal[4], seal[5],
        "PATH=/usr/bin:/bin", NULL};
    char *arguments[] = {state->runtime_executable,
        "--codex-app-server-observer", NULL};
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attributes;
    bool actions_ready = posix_spawn_file_actions_init(&actions) == 0;
    bool attributes_ready = actions_ready && posix_spawnattr_init(&attributes) == 0;
    int setup_error = actions_ready ? posix_spawn_file_actions_addopen(
        &actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0) : EINVAL;
    if (setup_error == 0) setup_error = posix_spawn_file_actions_addopen(
        &actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    if (setup_error == 0) setup_error = posix_spawn_file_actions_addopen(
        &actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
    if (setup_error == 0 && attributes_ready) setup_error = posix_spawnattr_setflags(
        &attributes, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP);
    if (setup_error == 0) setup_error = posix_spawnattr_setpgroup(&attributes, 0);
    pid_t child = 0;
    int spawn_error = setup_error == 0 && spaces_worker_sealed_identity_still_current(&identity)
        ? posix_spawn(&child, state->runtime_executable, &actions, &attributes,
                      arguments, environment) : EPERM;
    if (attributes_ready) posix_spawnattr_destroy(&attributes);
    if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    if (spawn_error == 0) state->child = child;
cleanup:
    free(provider_state); free(provider_home); free(temporary);
    free(source_uid); if (source_token != NULL) spaces_codex_observer_clear(source_token, strlen(source_token));
    free(source_token); spaces_worker_provider_seal_environment_destroy(seal);
    return state->child > 0;
}

static void spaces_codex_observer_tick(spaces_codex_observer_supervisor_t *state) {
    if (!state->enabled) return;
    if (state->child > 0) {
        int status = 0;
        pid_t waited = waitpid(state->child, &status, WNOHANG);
        if (waited == 0 || (waited < 0 && errno == EINTR)) goto schedule;
        if (waited != state->child || spaces_worker_settle_process_group(
                state->child, true, 0) != SPACES_WORKER_SETTLEMENT_ABSENT) {
            state->enabled = false; return;
        }
        state->child = 0;
    }
    (void)spaces_codex_observer_spawn_locked(state);
schedule:
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), state->queue, ^{
        spaces_codex_observer_tick(state);
    });
}

static spaces_codex_observer_supervisor_t *spaces_codex_observer_supervisor_create(
    const char *runtime_executable
) {
    spaces_codex_observer_supervisor_t *state = calloc(1, sizeof(*state));
    if (state == NULL) return NULL;
    state->runtime_executable = strdup(runtime_executable);
    state->queue = dispatch_queue_create(
        "dev.spaceskit.worker-xpc.codex-observer", DISPATCH_QUEUE_SERIAL);
    if (state->runtime_executable == NULL || state->queue == NULL) return NULL;
    return state;
}

static bool spaces_codex_observer_handles(const char *operation) {
    return operation != NULL && strcmp(
        operation, spaces_worker_persistent_codex_observer.start_operation) == 0;
}

static void spaces_codex_observer_handle(
    spaces_codex_observer_supervisor_t *state, xpc_session_t peer, xpc_object_t message
) {
    const char *selector = xpc_dictionary_get_string(message, "provider_state_ref");
    const char *source_uid = xpc_dictionary_get_string(message, "source_uid");
    size_t token_length = 0;
    const void *token = xpc_dictionary_get_data(message, "source_token", &token_length);
    bool enabled = xpc_dictionary_get_bool(message, "enabled");
    bool valid = spaces_codex_observer_exact_keys(message)
        && xpc_dictionary_get_bool(message, "provider_governed")
        && selector != NULL && strcmp(selector, spaces_worker_persistent_codex_observer.state_ref) == 0
        && spaces_codex_observer_source_uid_valid(source_uid)
        && token != NULL && token_length == SPACES_CODEX_OBSERVER_TOKEN_BYTES;
    __block bool applied = false;
    if (valid) dispatch_sync(state->queue, ^{
        if (!enabled) {
            if (state->source_uid != NULL && strcmp(state->source_uid, source_uid) == 0
                && memcmp(state->source_token, token, token_length) == 0) {
                spaces_codex_observer_stop_locked(state); applied = true;
            }
            return;
        }
        spaces_codex_observer_stop_locked(state);
        state->source_uid = strdup(source_uid);
        if (state->source_uid == NULL) return;
        memcpy(state->source_token, token, token_length); state->enabled = true;
        applied = spaces_codex_observer_spawn_locked(state);
        if (applied) spaces_codex_observer_tick(state);
        else spaces_codex_observer_stop_locked(state);
    });
    if (!valid) { xpc_session_cancel(peer); return; }
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) { xpc_session_cancel(peer); return; }
    xpc_dictionary_set_string(reply, "status", applied ? "ok" : "unavailable");
    xpc_dictionary_set_string(reply, "operation",
        applied ? spaces_worker_persistent_codex_observer.start_operation
                : spaces_worker_persistent_codex_observer.unavailable_operation);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply); if (error != NULL) xpc_session_cancel(peer);
}

static int32_t spaces_codex_observer_reply_result(xpc_object_t reply) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return EX_PROTOCOL;
    __block size_t count = 0; __block bool valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if ((strcmp(key, "status") != 0 && strcmp(key, "operation") != 0)
            || xpc_get_type(value) != XPC_TYPE_STRING) valid = false;
        return valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    if (!valid || count != 2 || status == NULL || operation == NULL) return EX_PROTOCOL;
    if (strcmp(status, "ok") == 0 && strcmp(operation,
            spaces_worker_persistent_codex_observer.start_operation) == 0) return EX_OK;
    if (strcmp(status, "unavailable") == 0 && strcmp(operation,
            spaces_worker_persistent_codex_observer.unavailable_operation) == 0)
        return EX_UNAVAILABLE;
    return EX_PROTOCOL;
}

int32_t spaces_worker_broker_client_set_codex_observer_enabled(
    spaces_worker_broker_client_t client, bool enabled, const char *source_uid,
    const void *source_token, size_t source_token_length
) {
    if (client == NULL || !spaces_codex_observer_source_uid_valid(source_uid)
        || source_token == NULL || source_token_length != SPACES_CODEX_OBSERVER_TOKEN_BYTES)
        return EX_USAGE;
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation",
        spaces_worker_persistent_codex_observer.start_operation);
    xpc_dictionary_set_bool(message, "enabled", enabled);
    xpc_dictionary_set_string(message, "provider_state_ref",
        spaces_worker_persistent_codex_observer.state_ref);
    xpc_dictionary_set_bool(message, "provider_governed", true);
    xpc_dictionary_set_string(message, "source_uid", source_uid);
    xpc_dictionary_set_data(message, "source_token", source_token, source_token_length);
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block int32_t result = EX_PROTOCOL;
    xpc_session_send_message_with_reply_async(client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error == NULL) result = spaces_codex_observer_reply_result(reply);
            dispatch_semaphore_signal(done);
        });
    xpc_release(message);
    if (dispatch_semaphore_wait(done,
        dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) != 0) return EX_TEMPFAIL;
    return result;
}

#include "worker-spawn-request.inc"
static napi_value spaces_spawn_verified_launch(
    napi_env env,
    napi_callback_info info,
    const spaces_spawn_image_descriptor_t *image,
    spaces_spawn_mode_t mode
) {
    /* This order is load-bearing: validate the seal, spawn suspended, re-stat
     * and validate the live image, build every fallible JS result, then resume.
     * Result-before-resume prevents a credentialed orphan on allocation failure;
     * every rejection kills and reaps the exact pid without SIGCONT. */
    size_t argument_count = 1;
    napi_value argument = NULL;
    if (napi_get_cb_info(env, info, &argument_count, &argument, NULL, NULL) != 0
        || argument_count != 1) {
        spaces_spawn_throw(env, "SPAWN_REQUEST_INVALID");
        return NULL;
    }
    if (spaces_spawn_slot.fenced) {
        spaces_spawn_throw(env, "SPAWN_FENCED");
        return NULL;
    }
    if (spaces_spawn_slot.live && !spaces_spawn_slot.reaped) {
        spaces_spawn_throw(env, "SPAWN_ALREADY_LIVE");
        return NULL;
    }
    if (spaces_spawn_next_generation == UINT64_MAX) {
        spaces_spawn_throw(env, "SPAWN_GENERATION_EXHAUSTED");
        return NULL;
    }
    spaces_spawn_request_t request;
    const char *request_error = spaces_spawn_parse_request(env, argument, image, mode, &request);
    if (request_error != NULL) { spaces_spawn_throw(env, request_error); return NULL; }
    /* Every Claude purpose runs the pinned Claude image with a fixed in-module argv and
     * environment; only the local-user probe swaps in the account-scoped builders. */
    const bool claude_mode = mode == SPACES_SPAWN_CLAUDE_CODE
        || mode == SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE || mode == SPACES_SPAWN_CLAUDE_LOGIN
        || mode == SPACES_SPAWN_CLAUDE_LOCAL_ACCOUNT_PROBE;
    int retained_leaf_fd = -1;
    struct stat retained_leaf_status = {0};
#if !SPACES_WORKER_SPAWN_SKIP_STATIC_VALIDATION
    if (!spaces_spawn_static_image_is_sealed(
            request.image, &request.identity, &retained_leaf_fd, &retained_leaf_status)) {
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        spaces_spawn_throw(env, "SPAWN_IMAGE_NOT_SEALED");
        return NULL;
    }
#endif
    spaces_discovery_custody_t custody;
    spaces_discovery_custody_init(&custody);
    const bool codex_provider_mode = mode == SPACES_SPAWN_PROVIDER
        || mode == SPACES_SPAWN_CODEX_OBSERVER;
    if (!codex_provider_mode && !claude_mode
        && !spaces_discovery_create_custody(mode, &custody, request.diagnostic)) {
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        spaces_spawn_throw(env, "SPAWN_DISCOVERY_ROOT_FAILED");
        return NULL;
    }
    spaces_browser_listener_t *browser = NULL;
    if (mode == SPACES_SPAWN_CLAUDE_LOGIN) {
        browser = spaces_browser_listener_create(request.enrollment_generation);
        if (!browser) {
            spaces_spawn_close_descriptor(&retained_leaf_fd);
            spaces_spawn_throw(env, "CLAUDE_BROWSER_REQUEST_UNAVAILABLE");
            return NULL;
        }
    }
    int stdin_pipe[2] = {-1, -1};
    int stdout_pipe[2] = {-1, -1};
    int stderr_pipe[2] = {-1, -1};
    if (pipe(stdin_pipe) != 0) {
        if (browser) spaces_browser_listener_release(browser);
        spaces_discovery_custody_clear(&custody);
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        spaces_spawn_throw(env, "SPAWN_PIPE_FAILED");
        return NULL;
    }
    if (pipe(stdout_pipe) != 0 || pipe(stderr_pipe) != 0) {
        spaces_spawn_close_descriptor(&stdin_pipe[0]);
        spaces_spawn_close_descriptor(&stdin_pipe[1]);
        spaces_spawn_close_descriptor(&stdout_pipe[0]);
        spaces_spawn_close_descriptor(&stdout_pipe[1]);
        spaces_spawn_close_descriptor(&stderr_pipe[0]);
        spaces_spawn_close_descriptor(&stderr_pipe[1]);
        if (browser) spaces_browser_listener_release(browser);
        spaces_discovery_custody_clear(&custody);
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        spaces_spawn_throw(env, "SPAWN_PIPE_FAILED");
        return NULL;
    }
    if (!spaces_spawn_set_cloexec(stdin_pipe[1])
        || !spaces_spawn_set_cloexec(stdout_pipe[0])
        || !spaces_spawn_set_cloexec(stderr_pipe[0])) {
        spaces_spawn_close_descriptor(&stdin_pipe[0]);
        spaces_spawn_close_descriptor(&stdin_pipe[1]);
        spaces_spawn_close_descriptor(&stdout_pipe[0]);
        spaces_spawn_close_descriptor(&stdout_pipe[1]);
        spaces_spawn_close_descriptor(&stderr_pipe[0]);
        spaces_spawn_close_descriptor(&stderr_pipe[1]);
        if (browser) spaces_browser_listener_release(browser);
        spaces_discovery_custody_clear(&custody);
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        spaces_spawn_throw(env, "SPAWN_PIPE_FAILED");
        return NULL;
    }
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attributes;
    bool actions_ready = posix_spawn_file_actions_init(&actions) == 0;
    bool attributes_ready = posix_spawnattr_init(&attributes) == 0;
    int spawn_result = actions_ready && attributes_ready ? 0 : EINVAL;
    if (spawn_result == 0) {
        spawn_result = posix_spawnattr_setflags(
            &attributes,
            POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_CLOEXEC_DEFAULT
                | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    }
    if (spawn_result == 0) spawn_result = spaces_spawn_reset_signal_state(&attributes);
    if (spawn_result == 0) spawn_result = posix_spawn_file_actions_adddup2(&actions, stdin_pipe[0], STDIN_FILENO);
    if (spawn_result == 0) spawn_result = posix_spawn_file_actions_adddup2(&actions, stdout_pipe[1], STDOUT_FILENO);
    if (spawn_result == 0) spawn_result = posix_spawn_file_actions_adddup2(&actions, stderr_pipe[1], STDERR_FILENO);
    if (spawn_result == 0) {
        spawn_result = codex_provider_mode
            ? posix_spawn_file_actions_addchdir(&actions, request.child_home)
            : claude_mode
                ? posix_spawn_file_actions_addchdir(
                    &actions, mode == SPACES_SPAWN_CLAUDE_CODE ? request.workspace : request.child_home)
            : posix_spawn_file_actions_addfchdir(&actions, custody.root_fd);
    }
    char home_variable[PATH_MAX + 8];
    char codex_home_variable[PATH_MAX + 16];
    int home_written = snprintf(home_variable, sizeof(home_variable), "HOME=%s",
        codex_provider_mode ? request.child_home
            : (mode == SPACES_SPAWN_PROVIDER ? request.child_home : "."));
    int codex_written = snprintf(codex_home_variable, sizeof(codex_home_variable),
        "CODEX_HOME=%s", codex_provider_mode ? request.codex_home
            : (mode == SPACES_SPAWN_PROVIDER ? request.codex_home : ".codex"));
    if (home_written <= 0 || (size_t)home_written >= sizeof(home_variable)
        || codex_written <= 0 || (size_t)codex_written >= sizeof(codex_home_variable)) {
        spawn_result = ENAMETOOLONG;
    }
    char *provider_argv[SPACES_CODEX_RESTRICTED_ARGUMENT_COUNT + 2] = {0};
    provider_argv[0] = (char *)(uintptr_t)request.executable;
    for (size_t i = 0; i < SPACES_CODEX_RESTRICTED_ARGUMENT_COUNT; i++)
        provider_argv[i + 1] = (char *)(uintptr_t)spaces_codex_restricted_arguments[i];
    char *const provider_governed_argv[] = {
        (char *)(uintptr_t)request.executable,
        (char *)(uintptr_t)"app-server",
        (char *)(uintptr_t)"--listen",
        (char *)(uintptr_t)"stdio://",
        NULL,
    };
    char observer_endpoint[PATH_MAX + 8];
    int observer_endpoint_written = snprintf(
        observer_endpoint, sizeof(observer_endpoint), "unix://%s", request.socket_path);
    if (mode == SPACES_SPAWN_CODEX_OBSERVER
        && (observer_endpoint_written <= 0
            || (size_t)observer_endpoint_written >= sizeof(observer_endpoint))) spawn_result = ENAMETOOLONG;
    char *const observer_argv[] = {
        (char *)(uintptr_t)request.executable,
        (char *)(uintptr_t)"app-server",
        (char *)(uintptr_t)"--listen",
        observer_endpoint,
        NULL,
    };
    char *const version_argv[] = {
        (char *)(uintptr_t)request.executable,
        (char *)(uintptr_t)spaces_spawn_version_argument,
        NULL,
    };
    char *const schema_argv[] = {
        (char *)(uintptr_t)request.executable,
        (char *)(uintptr_t)spaces_spawn_schema_argument_one,
        (char *)(uintptr_t)spaces_spawn_schema_argument_two,
        (char *)(uintptr_t)spaces_spawn_schema_argument_three,
        (char *)(uintptr_t)"schemas",
        NULL,
    };
    char *claude_account_probe_argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY] = {0};
    char *const *child_argv = mode == SPACES_SPAWN_CODEX_OBSERVER
        ? observer_argv
        : mode == SPACES_SPAWN_PROVIDER
        ? (request.provider_governed ? provider_governed_argv : provider_argv)
        : (mode == SPACES_SPAWN_DISCOVERY_VERSION
            ? version_argv
            : (mode == SPACES_SPAWN_DISCOVERY_SCHEMA
                ? schema_argv : claude_account_probe_argv));
    char *const child_environment[] = {
        home_variable,
        codex_home_variable,
        (char *)(uintptr_t)spaces_spawn_path_value,
        (char *)(uintptr_t)spaces_spawn_tmpdir_value,
        (char *)(uintptr_t)spaces_spawn_lang_value,
        (char *)(uintptr_t)spaces_spawn_lc_all_value,
        (char *)(uintptr_t)spaces_spawn_no_color_value,
        NULL,
    };
    char *claude_argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY] = {0};
    char claude_environment_storage[SPACES_CLAUDE_CODE_ENROLLMENT_STORAGE_COUNT][4096] = {{0}};
    char *claude_environment[SPACES_CLAUDE_CODE_ENROLLMENT_ENVIRONMENT_COUNT + 1] = {0};
    char codex_local_environment_storage[SPACES_CODEX_LOCAL_ACCOUNT_STORAGE_COUNT]
        [SPACES_CODEX_LOCAL_ACCOUNT_VALUE_CAPACITY] = {{0}};
    char *codex_local_environment[SPACES_CODEX_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1] = {0};
    if (codex_provider_mode && request.provider_governed
        && !spaces_spawn_codex_build_local_account_environment(
            codex_local_environment_storage, codex_local_environment)) spawn_result = EINVAL;
    if (mode == SPACES_SPAWN_CLAUDE_LOCAL_ACCOUNT_PROBE) {
        /* Status only, against the existing local account: safe-mode `auth status --json`, HOME and
         * USER from the effective-uid record, TMPDIR from the validated Spaces-owned provider home,
         * and no CLAUDE_CONFIG_DIR so the CLI keeps its default configuration namespace. */
        if (!spaces_spawn_claude_code_build_local_account_probe_argv(claude_account_probe_argv)
            || !spaces_spawn_claude_code_build_local_account_probe_environment(
                request.child_home, claude_environment_storage, claude_environment)) {
            spawn_result = EINVAL;
        }
    } else if (mode == SPACES_SPAWN_CLAUDE_CODE) {
        if (!spaces_spawn_claude_code_build_argv(
                request.model_ref, request.resume_present ? request.resume_ref : NULL, claude_argv)
            || !spaces_spawn_claude_code_build_environment(
                request.child_home, claude_environment_storage, claude_environment)) {
            spawn_result = EINVAL;
        }
        child_argv = claude_argv;
    } else if (mode == SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE) {
        if (!spaces_spawn_claude_code_build_account_probe_argv(claude_account_probe_argv)
            || !spaces_spawn_claude_code_build_environment(
                request.child_home, claude_environment_storage, claude_environment)) {
            spawn_result = EINVAL;
        }
    }
    if (mode == SPACES_SPAWN_CLAUDE_LOGIN) {
        if (!spaces_spawn_claude_code_build_login_argv(claude_argv)
            || !spaces_spawn_claude_code_build_enrollment_environment(
                request.child_home, spaces_browser_listener_helper(browser),
                spaces_browser_listener_socket(browser), request.enrollment_generation,
                claude_environment_storage, claude_environment)) spawn_result = EINVAL;
        child_argv = claude_argv;
    }
    pid_t pid = -1;
    if (spawn_result == 0) {
        spawn_result = posix_spawn(
            &pid, request.executable, &actions, &attributes, child_argv,
            claude_mode ? claude_environment
                : request.provider_governed ? codex_local_environment : child_environment);
    }
    if (actions_ready) (void)posix_spawn_file_actions_destroy(&actions);
    if (attributes_ready) (void)posix_spawnattr_destroy(&attributes);
    spaces_spawn_close_descriptor(&stdin_pipe[0]);
    spaces_spawn_close_descriptor(&stdout_pipe[1]);
    spaces_spawn_close_descriptor(&stderr_pipe[1]);
    if (spawn_result != 0 || pid <= 0) {
        spaces_spawn_close_descriptor(&stdin_pipe[1]);
        spaces_spawn_close_descriptor(&stdout_pipe[0]);
        spaces_spawn_close_descriptor(&stderr_pipe[0]);
        if (browser) spaces_browser_listener_release(browser);
        spaces_discovery_custody_clear(&custody);
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        spaces_spawn_throw(env, "SPAWN_FAILED");
        return NULL;
    }
    bool verified = spaces_spawn_file_facts_match(
            request.image, &request.identity, retained_leaf_fd, &retained_leaf_status)
        && spaces_spawn_live_image_is_sealed(request.image, pid, &request.identity);
    if (!verified) {
        bool discarded = spaces_spawn_discard_suspended_child(pid);
        spaces_spawn_close_descriptor(&stdin_pipe[1]);
        spaces_spawn_close_descriptor(&stdout_pipe[0]);
        spaces_spawn_close_descriptor(&stderr_pipe[0]);
        if (browser) spaces_browser_listener_release(browser);
        spaces_discovery_custody_clear(&custody);
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        if (!discarded) spaces_spawn_fail_stop();
        spaces_spawn_throw(
            env, discarded ? "SPAWN_LIVE_IMAGE_MISMATCH" : "SPAWN_FENCED");
        return NULL;
    }
    uint64_t generation = spaces_spawn_next_generation + 1;
    spaces_spawn_token_t *token = calloc(1, sizeof(*token));
    if (token != NULL) token->generation = generation;
    napi_value result = NULL;
    napi_value handle = NULL;
    napi_value stdin_value = NULL;
    napi_value stdout_value = NULL;
    napi_value stderr_value = NULL;
    bool token_owned_by_external = false;
    if (token == NULL
        || napi_create_object(env, &result) != 0
        || (napi_create_external(
                env, token, spaces_spawn_token_finalize, NULL, &handle) != 0
            ? true
            : (token_owned_by_external = true, false))
        || napi_create_int32(env, stdin_pipe[1], &stdin_value) != 0
        || napi_create_int32(env, stdout_pipe[0], &stdout_value) != 0
        || napi_create_int32(env, stderr_pipe[0], &stderr_value) != 0
        || napi_set_named_property(env, result, "handle", handle) != 0
        || napi_set_named_property(env, result, "stdin", stdin_value) != 0
        || napi_set_named_property(env, result, "stdout", stdout_value) != 0
        || napi_set_named_property(env, result, "stderr", stderr_value) != 0
        || SPACES_WORKER_SPAWN_FAIL_RESULT_BUILD) {
        bool discarded = spaces_spawn_discard_suspended_child(pid);
        spaces_spawn_close_descriptor(&stdin_pipe[1]);
        spaces_spawn_close_descriptor(&stdout_pipe[0]);
        spaces_spawn_close_descriptor(&stderr_pipe[0]);
        if (!token_owned_by_external) free(token);
        if (browser) spaces_browser_listener_release(browser);
        spaces_discovery_custody_clear(&custody);
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        if (!discarded) spaces_spawn_fail_stop();
        spaces_spawn_throw(env, "SPAWN_RESULT_INVALID");
        return NULL;
    }
    spaces_spawn_next_generation = generation;
    spaces_spawn_slot.pid = pid;
    spaces_spawn_slot.live = true;
    spaces_spawn_slot.reaped = false;
    spaces_spawn_slot.generation = generation;
    spaces_spawn_slot.token = token;
    spaces_spawn_slot.wait_started = false;
    spaces_spawn_slot.wait_request = NULL;
    spaces_spawn_slot.custody = custody;
    spaces_discovery_custody_init(&custody);
    spaces_spawn_slot.browser = browser;
    spaces_spawn_slot.browser_cancelled = false;
    spaces_spawn_slot.browser_requested = false;
    if (browser) {
        spaces_spawn_slot.browser_identity = request.identity;
        spaces_spawn_slot.browser_image_status = retained_leaf_status;
        spaces_spawn_slot.browser_image_fd = retained_leaf_fd;
        retained_leaf_fd = -1;
    }
    if (kill(pid, SIGCONT) != 0) {
        bool discarded = spaces_spawn_discard_suspended_child(pid);
        spaces_spawn_close_descriptor(&stdin_pipe[1]);
        spaces_spawn_close_descriptor(&stdout_pipe[0]);
        spaces_spawn_close_descriptor(&stderr_pipe[0]);
        if (discarded) {
            spaces_spawn_release_slot();
        } else {
            spaces_spawn_fail_stop();
        }
        spaces_spawn_throw(env, "SPAWN_RESUME_FAILED");
        spaces_spawn_close_descriptor(&retained_leaf_fd);
        return NULL;
    }
    spaces_spawn_close_descriptor(&retained_leaf_fd);
    return result;
}
static napi_value spawn_verified_installed_codex(napi_env env, napi_callback_info info) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_codex_image(), SPACES_SPAWN_PROVIDER);
}
static napi_value spawn_verified_installed_codex_observer(napi_env env, napi_callback_info info) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_codex_image(), SPACES_SPAWN_CODEX_OBSERVER);
}
static napi_value spawn_verified_installed_claude_code(napi_env env, napi_callback_info info) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_claude_code_image(), SPACES_SPAWN_CLAUDE_CODE);
}
static napi_value spawn_verified_installed_claude_code_account_probe(
    napi_env env, napi_callback_info info
) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_claude_code_image(), SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE);
}
static napi_value spawn_verified_installed_claude_code_local_account_probe(
    napi_env env, napi_callback_info info
) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_claude_code_image(), SPACES_SPAWN_CLAUDE_LOCAL_ACCOUNT_PROBE);
}
static napi_value spawn_verified_installed_codex_version(napi_env env, napi_callback_info info) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_codex_image(), SPACES_SPAWN_DISCOVERY_VERSION);
}
static napi_value spawn_verified_installed_codex_schema(napi_env env, napi_callback_info info) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_codex_image(), SPACES_SPAWN_DISCOVERY_SCHEMA);
}
static napi_value spawn_verified_installed_claude_code_login(napi_env env, napi_callback_info info) {
    return spaces_spawn_verified_launch(
        env, info, spaces_spawn_claude_code_image(), SPACES_SPAWN_CLAUDE_LOGIN);
}

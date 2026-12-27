typedef struct {
    bool exit_observed;
    bool clean_exit;
    bool settled;
    bool integrity_violation;
    spaces_worker_settlement_result_t settlement;
} spaces_worker_terminal_wait_t;

static bool spaces_worker_classifier_normalize_sources(
    const int sources[4], int normalized[4]
) {
    for (size_t index = 0; index < 4; index += 1) normalized[index] = -1;
    for (size_t index = 0; index < 4; index += 1) {
        normalized[index] = fcntl(sources[index], F_DUPFD_CLOEXEC, 9);
        if (normalized[index] < 0) {
            for (size_t prior = 0; prior < index; prior += 1) {
                close(normalized[prior]);
                normalized[prior] = -1;
            }
            return false;
        }
    }
    return true;
}

static void spaces_worker_classifier_close_normalized(int normalized[4]) {
    for (size_t index = 0; index < 4; index += 1) {
        if (normalized[index] >= 0) close(normalized[index]);
        normalized[index] = -1;
    }
}

// Shared direct-child observation and reap-last settlement for provider and classifier spawns.
static spaces_worker_terminal_wait_t spaces_worker_wait_for_exit(
    spaces_worker_generation_t *generation
) {
    spaces_worker_terminal_wait_t wait = {
        .exit_observed = false,
        .clean_exit = false,
        .settled = false,
        .integrity_violation = false,
        .settlement = SPACES_WORKER_SETTLEMENT_FAILED,
    };
    for (size_t attempt = 0; attempt < 50; attempt += 1) {
        int status = 0;
        bool still_running = false;
        bool integrity_violation = false;
        if (spaces_worker_observe_leader_exit(
                generation->child, &status, &still_running, &integrity_violation
            )) {
            pid_t process_group = generation->child;
            generation->direct_child_reaped = true;
            generation->direct_child_status = status;
            wait.exit_observed = true;
            wait.clean_exit = (status & 0x7F) == 0 && ((status >> 8) & 0xFF) == 0;
            wait.settled = true;
            wait.settlement = spaces_worker_settle_process_group_with_status(
                process_group, true, status, generation->generation);
            return wait;
        }
        if (integrity_violation) {
            wait.integrity_violation = true;
            spaces_worker_quarantine_fail_stop();
            return wait;
        }
        usleep(100000);
    }
    return wait;
}

static bool spaces_worker_spawn_classifier(
    const char *runtime_executable,
    int artifact_fd, int receipt_fd, int classification_fd,
    const spaces_codex_transaction_credentials_t *credentials,
    const uint8_t preparation_receipt_sha256[SPACES_CODEX_TRANSACTION_DIGEST_LENGTH],
    const uint8_t release_bindings_sha256[SPACES_CODEX_TRANSACTION_DIGEST_LENGTH]
) {
    if (runtime_executable == NULL || credentials == NULL
        || artifact_fd < 0 || receipt_fd < 0 || classification_fd < 0) return false;
    int normalized_sources[4] = {-1, -1, -1, -1};
    char *nonce_hex = spaces_worker_hex(
        credentials->nonce, sizeof(credentials->nonce));
    char *nonce_environment = NULL;
    bool environment_valid = nonce_hex != NULL
        && asprintf(&nonce_environment,
            "SPACES_CODEX_TRANSACTION_NONCE_HEX=%s", nonce_hex) >= 0;
    free(nonce_hex);
    if (!environment_valid) goto cleanup;

    int release_context_pipe[2] = {-1, -1};
    if (pipe(release_context_pipe) != 0
        || fcntl(release_context_pipe[0], F_SETFD, FD_CLOEXEC) != 0
        || fcntl(release_context_pipe[1], F_SETFD, FD_CLOEXEC) != 0) goto cleanup_pipe;
    uint8_t release_context[70] = { 'S', 'C', 'R', 'C', 0, 1 };
    memcpy(release_context + 6, preparation_receipt_sha256,
        SPACES_CODEX_TRANSACTION_DIGEST_LENGTH);
    memcpy(release_context + 38, release_bindings_sha256,
        SPACES_CODEX_TRANSACTION_DIGEST_LENGTH);
    size_t release_offset = 0;
    while (release_offset < sizeof(release_context)) {
        ssize_t count = write(release_context_pipe[1], release_context + release_offset,
            sizeof(release_context) - release_offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) goto cleanup_pipe;
        release_offset += (size_t)count;
    }
    if (close(release_context_pipe[1]) != 0) goto cleanup_pipe;
    release_context_pipe[1] = -1;

    const int classifier_sources[4] = {
        artifact_fd, receipt_fd, release_context_pipe[0], classification_fd,
    };
    if (!spaces_worker_classifier_normalize_sources(
            classifier_sources, normalized_sources)) goto cleanup_pipe;

    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0) goto cleanup_pipe;
    int action_error = posix_spawn_file_actions_addopen(
            &actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0)
        ?: posix_spawn_file_actions_addopen(
            &actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0)
        ?: posix_spawn_file_actions_addopen(
            &actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0)
        ?: posix_spawn_file_actions_adddup2(&actions, normalized_sources[0], 5)
        ?: posix_spawn_file_actions_adddup2(&actions, normalized_sources[1], 6)
        ?: posix_spawn_file_actions_adddup2(&actions, normalized_sources[2], 7)
        ?: posix_spawn_file_actions_adddup2(&actions, normalized_sources[3], 8);
    if (action_error != 0) {
        posix_spawn_file_actions_destroy(&actions);
        goto cleanup_pipe;
    }
    posix_spawnattr_t attributes;
    int attribute_error = posix_spawnattr_init(&attributes);
    bool attributes_initialized = attribute_error == 0;
    if (attribute_error == 0) {
        attribute_error = posix_spawnattr_setflags(
            &attributes, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP);
    }
    if (attribute_error == 0) {
        attribute_error = posix_spawnattr_setpgroup(&attributes, 0);
    }
    if (attribute_error != 0) {
        if (attributes_initialized) posix_spawnattr_destroy(&attributes);
        posix_spawn_file_actions_destroy(&actions);
        goto cleanup_pipe;
    }
    char *environment[] = {
        "SPACES_CODEX_ARTIFACT_FD=5",
        "SPACES_CODEX_RECEIPT_FD=6",
        "SPACES_CODEX_RELEASE_CONTEXT_FD=7",
        "SPACES_WORKER_DIAGNOSTIC_FD=8",
        nonce_environment,
        NULL,
    };
    char *arguments[] = {
        (char *)runtime_executable,
        "--codex-compatibility-classifier",
        NULL,
    };
    pid_t child = 0;
    int spawn_error = posix_spawn(
        &child, runtime_executable, &actions, &attributes, arguments, environment);
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    spaces_worker_classifier_close_normalized(normalized_sources);
    (void)close(release_context_pipe[0]);
    release_context_pipe[0] = -1;
    if (spawn_error != 0) goto cleanup;

    spaces_worker_generation_t classifier = {0};
    classifier.child = child;
    classifier.input_descriptor = -1;
    classifier.output_descriptor = -1;
    classifier.control_input_descriptor = -1;
    classifier.control_output_descriptor = -1;
    classifier.generation = credentials->generation;
    spaces_worker_terminal_wait_t wait = spaces_worker_wait_for_exit(&classifier);
    if (!wait.settled && !wait.integrity_violation) {
        (void)spaces_worker_settle_process_group(
            child, false, credentials->generation);
    }
    free(nonce_environment);
    return wait.settled && wait.clean_exit
        && wait.settlement == SPACES_WORKER_SETTLEMENT_ABSENT;

cleanup_pipe:
    spaces_worker_classifier_close_normalized(normalized_sources);
    if (release_context_pipe[0] >= 0) close(release_context_pipe[0]);
    if (release_context_pipe[1] >= 0) close(release_context_pipe[1]);
cleanup:
    free(nonce_environment);
    return false;
}

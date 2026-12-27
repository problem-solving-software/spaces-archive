#include <os/log.h>

static void *spaces_codex_read_frame_until(
    int descriptor, size_t *length, int64_t deadline_ms, bool *empty_output
) {
    if (empty_output != NULL) *empty_output = false;
    uint8_t header[4];
    while (true) {
        if (!spaces_worker_wait_descriptor_until(descriptor, POLLIN, deadline_ms)) return NULL;
        ssize_t count = read(descriptor, &header[0], 1);
        if (count < 0 && errno == EINTR) continue;
        if (count == 0) {
            if (empty_output != NULL) *empty_output = true;
            return NULL;
        }
        if (count != 1 || !spaces_worker_read_exact_until(
                descriptor, &header[1], sizeof(header) - 1, deadline_ms)) return NULL;
        break;
    }
    size_t size = ((size_t)header[0] << 24) | ((size_t)header[1] << 16)
        | ((size_t)header[2] << 8) | (size_t)header[3];
    if (size == 0 || size > spaces_worker_maximum_frame_bytes) return NULL;
    void *bytes = malloc(size);
    if (bytes == NULL || !spaces_worker_read_exact_until(descriptor, bytes, size, deadline_ms)) {
        free(bytes);
        return NULL;
    }
    *length = size;
    return bytes;
}

static bool spaces_codex_preflight_is_known_incompatibility(int status) {
    return WIFEXITED(status) && (WEXITSTATUS(status) == 178
        || WEXITSTATUS(status) == 179 || WEXITSTATUS(status) == 180);
}

static spaces_codex_preflight_status_t spaces_codex_collect_preflight_evidence_internal(
    const char *runtime_executable,
    spaces_codex_preflight_evidence_t *evidence,
    bool (*validate)(spaces_codex_executable_report_t *),
    int64_t timeout_ms,
    pid_t *observed_probe_group
) {
    if (evidence == NULL) {
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=nullargs");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    memset(evidence, 0, sizeof(*evidence));
    if (runtime_executable == NULL) {
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=nullargs");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }

    // The single deadline for everything this function can control, established before the
    // first report rather than after the spawn.
    //
    // Starting it later would mean the caller's bound covered only the probe: the two strict
    // reports each perform signature evaluation, and the setup between them is unbounded work
    // the caller never agreed to wait through. One clock read here, consumed by the frame read,
    // the EOF proof, the reap, and the group settlement, is what makes the bound the total.
    //
    // Note the deliberate limit of the promise: the SecCode evaluation inside the two reports is
    // a synchronous call with no deadline parameter, so it is checked against the deadline
    // rather than interrupted by it. Every wait this function actually owns is bounded.
    int64_t started_ms = spaces_worker_monotonic_milliseconds();
    if (started_ms < 0) {
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=clock");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    const int64_t deadline_ms = started_ms + timeout_ms;

    // Report #1. A rejected installation is simply unavailable — it is the ordinary state on a
    // Mac without Codex, and it must not read as a fault.
    spaces_codex_executable_report_t before;
    if (validate == NULL || !validate(&before)) {
        return SPACES_CODEX_PREFLIGHT_UNAVAILABLE;
    }
    // A report that itself overran the shared bound is a failure, not evidence: the remaining
    // stages would otherwise run with no time left and report a timeout as a probe fault.
    {
        int64_t now_ms = spaces_worker_monotonic_milliseconds();
        if (now_ms < 0 || now_ms >= deadline_ms) {
            os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=reportdeadline");
            return SPACES_CODEX_PREFLIGHT_FAILURE;
        }
    }

    int output_pipe[2] = {-1, -1};
    if (pipe(output_pipe) != 0) {
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=setup");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0) {
        close(output_pipe[0]);
        close(output_pipe[1]);
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=setup");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    // stdin from /dev/null: this mode reads nothing, and an inherited stdin would be a channel
    // it never agreed to have.
    int action_error = posix_spawn_file_actions_addopen(
        &actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0
    ) ?: posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDOUT_FILENO);
    if (action_error != 0) {
        posix_spawn_file_actions_destroy(&actions);
        close(output_pipe[0]);
        close(output_pipe[1]);
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=setup");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    char *arguments[] = {
        (char *)runtime_executable,
        "--installed-codex-preflight",
        NULL
    };
    posix_spawnattr_t attributes;
    int attributes_error = posix_spawnattr_init(&attributes);
    bool attributes_initialized = attributes_error == 0;
    if (attributes_error == 0) {
        // The probe leads its own group, and this function owns that group for the whole
        // outer deadline. That ownership is what lets the Worker run its discovery commands in
        // `shared` mode: one owner, one deadline, one reap of everything the probe created.
        attributes_error = posix_spawnattr_setflags(
            &attributes, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP
        );
        if (attributes_error == 0) {
            attributes_error = posix_spawnattr_setpgroup(&attributes, 0);
        }
    }
    if (attributes_error != 0) {
        if (attributes_initialized) posix_spawnattr_destroy(&attributes);
        posix_spawn_file_actions_destroy(&actions);
        close(output_pipe[0]);
        close(output_pipe[1]);
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=setup");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    // Report A is the only authority the preflight Worker may use for its two nested Codex
    // launches. Render its exact six fields losslessly into the same closed private names used by
    // persistent execution. The Worker must consume all six and the native addon must compare
    // each suspended child to them; re-measuring the current path in the Worker would authorize a
    // replacement rather than the image the broker admitted here.
    spaces_codex_sealed_identity_t candidate_identity = {
        .cdhash_length = before.cdhash_length,
        .device = before.device,
        .inode = before.inode,
        .size = before.size,
        .modification_seconds = before.modification_seconds,
        .modification_nanoseconds = before.modification_nanoseconds
    };
    memcpy(
        candidate_identity.cdhash,
        before.cdhash,
        SPACES_CODEX_REPORT_CDHASH_LENGTH
    );
    char *seal_environment[SPACES_CODEX_SEAL_ENVIRONMENT_COUNT];
    if (!spaces_codex_seal_environment_build(
            &candidate_identity, seal_environment
        )) {
        posix_spawnattr_destroy(&attributes);
        posix_spawn_file_actions_destroy(&actions);
        close(output_pipe[0]);
        close(output_pipe[1]);
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=seal-environment");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    char *environment[SPACES_CODEX_SEAL_ENVIRONMENT_COUNT + 3] = {
        "SPACES_WORKER_OUTPUT_FD=1",
        "SPACES_WORKER_MAXIMUM_FRAME_BYTES=1048576",
        seal_environment[0],
        seal_environment[1],
        seal_environment[2],
        seal_environment[3],
        seal_environment[4],
        seal_environment[5],
        NULL
    };
    pid_t child = 0;
    int spawn_error = posix_spawn(
        &child, runtime_executable, &actions, &attributes, arguments, environment
    );
    spaces_codex_seal_environment_destroy(seal_environment);
    if (observed_probe_group != NULL) *observed_probe_group = spawn_error == 0 ? child : 0;
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    close(output_pipe[1]);
    output_pipe[1] = -1;
    if (spawn_error != 0) {
        close(output_pipe[0]);
        os_log_error(
            OS_LOG_DEFAULT,
            "codex-preflight failure stage=spawn error=%{public}d",
            spawn_error
        );
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }

    size_t body_length = 0;
    bool empty_output = false;
    void *body = spaces_codex_read_frame_until(
        output_pipe[0], &body_length, deadline_ms, &empty_output
    );

    // Exactly one frame, then EOF. A second frame — or any trailing byte — means the child is
    // not the entrypoint this function launched, so the first frame's contents prove nothing.
    // Proven under the same outer deadline, so a descendant holding the write end open cannot
    // stall the collector past the bound; a timeout there is simply another failure.
    bool clean_eof = empty_output;
    if (body != NULL) {
        clean_eof = spaces_worker_read_eof_until(output_pipe[0], deadline_ms);
    }
    close(output_pipe[0]);
    output_pipe[0] = -1;

    // Reap under the same deadline. A fixed attempt count here would be a second, independent
    // bound: on a machine where each iteration sleeps longer than assumed it would overrun the
    // caller's deadline, and on a fast one it would give up before the deadline was spent.
    // Status is *observed*, never reaped here. Reaping would release the pin at exactly the moment
    // the group may still hold descendants that must be signalled; the reap is settlement's last
    // act, after enumeration proves nothing but the leader remains.
    int status = 0;
    bool reaped = false;
    while (true) {
        bool still_running = false;
        bool integrity_violation = false;
        if (spaces_worker_observe_leader_exit(
                child, &status, &still_running, &integrity_violation
            )) {
            reaped = true;
            break;
        }
        if (integrity_violation) {
            // The pin was released without our reap. Nothing further may be signalled, probed, or
            // enrolled for this group, so settlement is not entered at all — it would signal.
            // Only reachable past the fail-stop under the DEBUG observation seam.
            spaces_worker_quarantine_fail_stop();
            free(body);
            os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=observationintegrity");
            return SPACES_CODEX_PREFLIGHT_FAILURE;
        }
        int64_t now_ms = spaces_worker_monotonic_milliseconds();
        if (now_ms < 0 || now_ms >= deadline_ms) break;
        usleep(2000);
    }
    // The group is cleared unconditionally, on every path. A probe that produced a perfect
    // frame and then left a descendant behind is still a leak, and this is the only owner in a
    // position to remove it. The settlement shares the one deadline: it escalates to SIGKILL
    // and reports the group's real state rather than buying a fresh grace window after expiry.
    // Origin generation 0: the spec is explicit that an absence is never recorded for a probe
    // group, which has no generation to record against.
    bool group_absent = spaces_worker_settle_process_group_until(
        child, reaped, status, deadline_ms, 0
    ) == SPACES_WORKER_SETTLEMENT_ABSENT;

#if DEBUG
    spaces_codex_preflight_apply_post_probe_stall();
#endif
    // The bound is a promise about the *answer*, not about each stage. Settlement can legitimately
    // finish after expiry — it is allowed a short post-SIGKILL allowance, and quarantine may have
    // taken the group — so the clock is re-read here rather than assumed still valid. Work that
    // completed late is not evidence: the caller has already stopped waiting for it, and returning
    // OK would be a success delivered outside the deadline.
    {
        int64_t now_ms = spaces_worker_monotonic_milliseconds();
        if (now_ms < 0 || now_ms >= deadline_ms) {
            free(body);
            memset(evidence, 0, sizeof(*evidence));
            os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=postsettlementdeadline");
            return SPACES_CODEX_PREFLIGHT_FAILURE;
        }
    }

    bool frame_present = body != NULL;
    bool decoded = body != NULL && clean_eof && reaped && group_absent
        && WIFEXITED(status) && WEXITSTATUS(status) == 0
        && spaces_codex_decode_preflight_body(body, body_length, evidence);
    free(body);
    bool incompatible = !decoded && empty_output && clean_eof && reaped && group_absent
        && spaces_codex_preflight_is_known_incompatibility(status);
    if (!decoded && !incompatible) {
        if (reaped && WIFEXITED(status)) {
            os_log_error(
                OS_LOG_DEFAULT,
                "codex-preflight failure stage=decode frame_present=%{public}d clean_eof=%{public}d reaped=%{public}d group_absent=%{public}d exited=%{public}d code=%{public}d",
                frame_present, clean_eof, reaped, group_absent, WIFEXITED(status), WEXITSTATUS(status)
            );
        } else if (reaped && WIFSIGNALED(status)) {
            os_log_error(
                OS_LOG_DEFAULT,
                "codex-preflight failure stage=decode frame_present=%{public}d clean_eof=%{public}d reaped=%{public}d group_absent=%{public}d signaled=%{public}d signal=%{public}d",
                frame_present, clean_eof, reaped, group_absent, WIFSIGNALED(status), WTERMSIG(status)
            );
        } else {
            os_log_error(
                OS_LOG_DEFAULT,
                "codex-preflight failure stage=decode frame_present=%{public}d clean_eof=%{public}d reaped=%{public}d group_absent=%{public}d",
                frame_present, clean_eof, reaped, group_absent
            );
        }
        memset(evidence, 0, sizeof(*evidence));
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }

    // Report #2, after the probe. The probe ran the very executable this evidence describes, so
    // the window between the two reports is exactly when a substitution would pay off: evidence
    // branded from report #1 would then describe a binary that no longer exists.
#if DEBUG
    spaces_codex_preflight_second_report_count += 1;
#endif
    spaces_codex_executable_report_t after;
    if (validate == NULL || !validate(&after)) {
        memset(evidence, 0, sizeof(*evidence));
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=secondreport");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    if (!spaces_codex_reports_match(&before, &after)) {
        memset(evidence, 0, sizeof(*evidence));
        os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=mismatch");
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
#if DEBUG
    spaces_codex_preflight_apply_post_report_stall();
#endif
    // Report #2 performs a signature evaluation, which is a synchronous call with no deadline
    // parameter — it is checked against the bound rather than interrupted by it. This is the last
    // point at which that check can still matter, so an evaluation that itself overran the bound
    // fails here instead of being returned as evidence.
    {
        int64_t now_ms = spaces_worker_monotonic_milliseconds();
        if (now_ms < 0 || now_ms >= deadline_ms) {
            memset(evidence, 0, sizeof(*evidence));
            os_log_error(OS_LOG_DEFAULT, "codex-preflight failure stage=finaldeadline");
            return SPACES_CODEX_PREFLIGHT_FAILURE;
        }
    }
    if (incompatible) {
        memset(evidence, 0, sizeof(*evidence));
        return SPACES_CODEX_PREFLIGHT_UNAVAILABLE;
    }
    evidence->report = after;
    return SPACES_CODEX_PREFLIGHT_OK;
}

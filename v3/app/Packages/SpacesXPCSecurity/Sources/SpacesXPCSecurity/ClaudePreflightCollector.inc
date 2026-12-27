#include <os/log.h>
#include <dirent.h>

#if DEBUG
static _Thread_local uint64_t spaces_claude_preflight_killed_before_resume_count;

uint64_t spaces_claude_preflight_killed_before_resume_count_for_testing(void) {
    return spaces_claude_preflight_killed_before_resume_count;
}
#endif

static bool spaces_claude_discard_suspended_child(pid_t child) {
    if (child <= 0 || kill(child, SIGKILL) != 0) return false;
    int status = 0; pid_t result;
    do { result = waitpid(child, &status, 0); } while (result < 0 && errno == EINTR);
#if DEBUG
    if (result == child) spaces_claude_preflight_killed_before_resume_count += 1;
#endif
    return result == child;
}

static bool spaces_claude_live_identity_matches(
    pid_t child, const spaces_codex_executable_report_t *admitted,
    bool enforce_pinned_requirement
) {
    CFNumberRef pid = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &child);
    if (pid == NULL) return false;
    const void *keys[] = { kSecGuestAttributePid };
    const void *values[] = { pid };
    CFDictionaryRef attributes = CFDictionaryCreate(kCFAllocatorDefault, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFRelease(pid);
    SecCodeRef code = NULL;
    OSStatus result = attributes == NULL ? errSecParam
        : SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &code);
    if (attributes != NULL) CFRelease(attributes);
    SecRequirementRef requirement = enforce_pinned_requirement
        ? spaces_claude_code_copy_requirement() : NULL;
    if (result == errSecSuccess && code != NULL && enforce_pinned_requirement) {
        result = requirement == NULL ? errSecAllocate
            : SecCodeCheckValidity(code, kSecCSDefaultFlags, requirement);
    }
    if (requirement != NULL) CFRelease(requirement);
    CFDictionaryRef information = NULL;
    if (result == errSecSuccess && code != NULL) {
        result = SecCodeCopySigningInformation((SecStaticCodeRef)code,
            kSecCSSigningInformation | kSecCSRequirementInformation | kSecCSDynamicInformation,
            &information);
    }
    bool matches = false;
    if (result == errSecSuccess && information != NULL && admitted != NULL
        && admitted->cdhash_length == SPACES_CODEX_REPORT_CDHASH_LENGTH) {
        CFStringRef identifier = CFDictionaryGetValue(information, kSecCodeInfoIdentifier);
        CFStringRef team = CFDictionaryGetValue(information, kSecCodeInfoTeamIdentifier);
        CFDataRef cdhash = CFDictionaryGetValue(information, kSecCodeInfoUnique);
        CFNumberRef flags = CFDictionaryGetValue(information, kSecCodeInfoFlags);
        char observed_identifier[SPACES_CODEX_REPORT_IDENTIFIER_CAPACITY] = {0};
        char observed_team[SPACES_CODEX_REPORT_TEAM_CAPACITY] = {0};
        uint32_t observed_flags = 0;
        bool identifier_ok = identifier != NULL
            && CFGetTypeID(identifier) == CFStringGetTypeID()
            && CFStringGetCString(identifier, observed_identifier, sizeof(observed_identifier),
                                  kCFStringEncodingUTF8);
        bool team_ok = team == NULL ? admitted->team[0] == '\0'
            : CFGetTypeID(team) == CFStringGetTypeID()
                && CFStringGetCString(team, observed_team, sizeof(observed_team),
                                      kCFStringEncodingUTF8);
        bool observed_runtime = flags != NULL && CFGetTypeID(flags) == CFNumberGetTypeID()
            && CFNumberGetValue(flags, kCFNumberSInt32Type, &observed_flags)
            && (observed_flags & kSecCodeSignatureRuntime) != 0;
        bool full_cdhash_ok = !enforce_pinned_requirement
            || spaces_claude_code_signing_hashes_match(information, admitted->cdhash);
        matches = identifier_ok && team_ok
            && strcmp(observed_identifier, admitted->identifier) == 0
            && strcmp(observed_team, admitted->team) == 0
            && observed_runtime == admitted->hardened_runtime
            && cdhash != NULL && CFGetTypeID(cdhash) == CFDataGetTypeID()
            && CFDataGetLength(cdhash) == SPACES_CODEX_REPORT_CDHASH_LENGTH
            && memcmp(CFDataGetBytePtr(cdhash), admitted->cdhash,
                      SPACES_CODEX_REPORT_CDHASH_LENGTH) == 0
            && full_cdhash_ok;
    }
    if (information != NULL) CFRelease(information);
    if (code != NULL) CFRelease(code);
    return matches;
}

static bool spaces_claude_live_identity_is_current(
    pid_t child, const spaces_codex_executable_report_t *admitted
) {
    if (spaces_claude_live_identity_matches(child, admitted, true)) return true;
    if (!spaces_claude_discard_suspended_child(child)) spaces_worker_quarantine_fail_stop();
    return false;
}

static bool spaces_claude_read_version_until(
    int descriptor, char version[SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY], int64_t deadline
) {
    size_t length = 0;
    while (true) {
        if (!spaces_worker_wait_descriptor_until(descriptor, POLLIN, deadline)) return false;
        uint8_t chunk[64];
        ssize_t count = read(descriptor, chunk, sizeof(chunk));
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 || length + (size_t)count >= SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY) return false;
        if (count == 0) break;
        memcpy(version + length, chunk, (size_t)count); length += (size_t)count;
    }
    while (length > 0 && (version[length - 1] == '\n' || version[length - 1] == '\r')) length -= 1;
    if (length == 0) return false;
    for (size_t index = 0; index < length; index += 1) {
        if ((uint8_t)version[index] < 0x20 || (uint8_t)version[index] > 0x7e) return false;
    }
    version[length] = '\0'; return true;
}

static bool spaces_claude_remove_probe_contents(
    int directory, size_t depth, size_t *remaining_entries
) {
    if (directory < 0 || depth > 16 || remaining_entries == NULL) return false;
    int iteration_descriptor = dup(directory);
    DIR *entries = iteration_descriptor < 0 ? NULL : fdopendir(iteration_descriptor);
    if (entries == NULL) {
        if (iteration_descriptor >= 0) close(iteration_descriptor);
        return false;
    }
    bool removed = true;
    while (removed) {
        errno = 0;
        struct dirent *entry = readdir(entries);
        if (entry == NULL) { removed = errno == 0; break; }
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
        if (*remaining_entries == 0) { removed = false; break; }
        *remaining_entries -= 1;
        struct stat status;
        if (fstatat(directory, entry->d_name, &status, AT_SYMLINK_NOFOLLOW) != 0) {
            removed = false; break;
        }
        if (S_ISDIR(status.st_mode)) {
            int child = openat(directory, entry->d_name,
                O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
            removed = child >= 0
                && spaces_claude_remove_probe_contents(child, depth + 1, remaining_entries);
            if (child >= 0) close(child);
            if (removed) removed = unlinkat(directory, entry->d_name, AT_REMOVEDIR) == 0;
        } else {
            removed = unlinkat(directory, entry->d_name, 0) == 0;
        }
    }
    closedir(entries);
    return removed;
}

static bool spaces_claude_remove_probe_directories(
    const char *configuration, const char *home, const char *root
) {
    if (configuration == NULL || home == NULL || root == NULL) return false;
    int directory = open(root, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    size_t remaining_entries = 4096;
    bool removed = directory >= 0
        && spaces_claude_remove_probe_contents(directory, 0, &remaining_entries);
    if (directory >= 0) close(directory);
    return removed && rmdir(root) == 0;
}

static spaces_codex_preflight_status_t spaces_claude_code_collect_preflight_evidence_internal(
    const char *executable, spaces_claude_code_preflight_evidence_t *evidence,
    bool (*validate)(spaces_codex_executable_report_t *), int64_t timeout_ms,
    pid_t *observed_probe_group, bool enforce_pinned_requirement,
    bool obstruct_configuration, char *observed_root, size_t observed_root_capacity
) {
    if (observed_probe_group != NULL) *observed_probe_group = 0;
    if (evidence == NULL || executable == NULL || validate == NULL || timeout_ms <= 0) return SPACES_CODEX_PREFLIGHT_FAILURE;
    memset(evidence, 0, sizeof(*evidence));
    int64_t started = spaces_worker_monotonic_milliseconds();
    if (started < 0 || timeout_ms > INT64_MAX - started) return SPACES_CODEX_PREFLIGHT_FAILURE;
    int64_t deadline = started + timeout_ms;
    spaces_codex_executable_report_t before;
    if (!validate(&before)) return SPACES_CODEX_PREFLIGHT_UNAVAILABLE;
    if (spaces_worker_monotonic_milliseconds() >= deadline) return SPACES_CODEX_PREFLIGHT_FAILURE;

    char root[] = "/tmp/spaces-claude-preflight.XXXXXX";
    char home[PATH_MAX] = {0}; char configuration[PATH_MAX] = {0};
    bool root_ready = mkdtemp(root) != NULL;
    if (root_ready && observed_root != NULL && observed_root_capacity > 0) {
        strlcpy(observed_root, root, observed_root_capacity);
    }
    bool paths_ready = root_ready
        && snprintf(home, sizeof(home), "%s/home", root) > 0
        && snprintf(configuration, sizeof(configuration), "%s/config", root) > 0;
    bool home_ready = paths_ready && mkdir(home, 0700) == 0;
    if (home_ready && obstruct_configuration && mkdir(configuration, 0700) == 0) {
        char marker[PATH_MAX] = {0};
        int written = snprintf(marker, sizeof(marker), "%s/occupied", configuration);
        int descriptor = written > 0 && (size_t)written < sizeof(marker)
            ? open(marker, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600) : -1;
        if (descriptor >= 0) close(descriptor);
    }
    bool directories_ready = home_ready && mkdir(configuration, 0700) == 0;
    int output_pipe[2] = {-1, -1}; posix_spawn_file_actions_t actions; posix_spawnattr_t attributes;
    bool actions_ready = directories_ready && pipe(output_pipe) == 0
        && posix_spawn_file_actions_init(&actions) == 0;
    bool attributes_ready = actions_ready && posix_spawnattr_init(&attributes) == 0;
    int setup_error = actions_ready ? posix_spawn_file_actions_addopen(
        &actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0) : EINVAL;
    if (setup_error == 0) setup_error = posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDOUT_FILENO);
    if (setup_error == 0) setup_error = posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDERR_FILENO);
    if (setup_error == 0 && !attributes_ready) setup_error = EINVAL;
    if (setup_error == 0 && attributes_ready) setup_error = posix_spawnattr_setflags(
        &attributes, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_START_SUSPENDED);
    if (setup_error == 0) setup_error = posix_spawnattr_setpgroup(&attributes, 0);
    char home_environment[PATH_MAX + 6]; char configuration_environment[PATH_MAX + 19];
    char temporary_environment[PATH_MAX + 8];
    snprintf(home_environment, sizeof(home_environment), "HOME=%s", home);
    snprintf(configuration_environment, sizeof(configuration_environment), "CLAUDE_CONFIG_DIR=%s", configuration);
    snprintf(temporary_environment, sizeof(temporary_environment), "TMPDIR=%s", root);
    char *arguments[] = {(char *)executable, "--version", NULL};
    char *environment[] = {configuration_environment, home_environment, "LANG=C", "NO_COLOR=1",
                           "PATH=/usr/bin:/bin", temporary_environment, NULL};
    pid_t child = 0;
    int spawn_error = setup_error == 0 ? posix_spawn(
        &child, executable, &actions, &attributes, arguments, environment) : setup_error;
    if (attributes_ready) posix_spawnattr_destroy(&attributes);
    if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    if (output_pipe[1] >= 0) close(output_pipe[1]);
    if (observed_probe_group != NULL && spawn_error == 0) *observed_probe_group = child;
    if (spawn_error != 0) {
        if (output_pipe[0] >= 0) close(output_pipe[0]);
        (void)spaces_claude_remove_probe_directories(configuration, home, root);
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    bool live = enforce_pinned_requirement ? spaces_claude_live_identity_is_current(child, &before)
        : spaces_claude_live_identity_matches(child, &before, false);
    if (!live) {
        if (!enforce_pinned_requirement && !spaces_claude_discard_suspended_child(child)) spaces_worker_quarantine_fail_stop();
        close(output_pipe[0]); (void)spaces_claude_remove_probe_directories(configuration, home, root);
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    if (kill(child, SIGCONT) != 0) {
        if (!spaces_claude_discard_suspended_child(child)) spaces_worker_quarantine_fail_stop();
        close(output_pipe[0]); (void)spaces_claude_remove_probe_directories(configuration, home, root);
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    char version[SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY] = {0};
    bool read_version = spaces_claude_read_version_until(output_pipe[0], version, deadline);
    close(output_pipe[0]);
    int status = 0; bool reaped = false;
    while (spaces_worker_monotonic_milliseconds() < deadline) {
        bool running = false, integrity = false;
        if (spaces_worker_observe_leader_exit(child, &status, &running, &integrity)) { reaped = true; break; }
        if (integrity) break;
        usleep(2000);
    }
    bool absent = spaces_worker_settle_process_group_until(child, reaped, status, deadline, 0)
        == SPACES_WORKER_SETTLEMENT_ABSENT;
    bool directories_removed = spaces_claude_remove_probe_directories(configuration, home, root);
    if (!read_version || !reaped || !absent || !directories_removed
        || !WIFEXITED(status) || WEXITSTATUS(status) != 0
        || spaces_worker_monotonic_milliseconds() >= deadline) return SPACES_CODEX_PREFLIGHT_FAILURE;
    spaces_codex_executable_report_t after;
    if (!validate(&after) || !spaces_codex_reports_match(&before, &after)
        || after.modification_nanoseconds >= 1000000000
        || spaces_worker_monotonic_milliseconds() >= deadline) return SPACES_CODEX_PREFLIGHT_FAILURE;
    evidence->report = after; strlcpy(evidence->version, version, sizeof(evidence->version));
    return SPACES_CODEX_PREFLIGHT_OK;
}

spaces_codex_preflight_status_t spaces_claude_code_collect_preflight_evidence(
    spaces_claude_code_preflight_evidence_t *evidence
) {
    return spaces_claude_code_collect_preflight_evidence_internal(
        "/opt/homebrew/Caskroom/claude-code/2.1.236/claude", evidence,
        spaces_claude_code_installed_image_validate, 40000, NULL, true,
        false, NULL, 0);
}

static spaces_codex_preflight_status_t spaces_claude_code_collect_preflight_evidence_for_supervisor(
    spaces_codex_enrollment_supervisor_t *supervisor,
    spaces_claude_code_preflight_evidence_t *evidence
) {
    spaces_codex_preflight_status_t status = spaces_claude_code_collect_preflight_evidence(evidence);
    spaces_codex_enrollment_supervisor_record_claude_preflight(
        supervisor, status == SPACES_CODEX_PREFLIGHT_OK ? evidence : NULL);
    return status;
}

#if DEBUG
spaces_codex_preflight_status_t spaces_claude_code_collect_preflight_evidence_for_testing_fixture(
    const char *executable, spaces_claude_code_preflight_evidence_t *evidence,
    bool (*validate)(spaces_codex_executable_report_t *), int64_t timeout_ms,
    pid_t *observed_probe_group
) {
    if (timeout_ms > 40000) return SPACES_CODEX_PREFLIGHT_FAILURE;
    return spaces_claude_code_collect_preflight_evidence_internal(
        executable, evidence, validate, timeout_ms, observed_probe_group, false,
        false, NULL, 0);
}

spaces_codex_preflight_status_t
spaces_claude_code_collect_preflight_with_obstructed_config_for_testing_fixture(
    const char *executable, spaces_claude_code_preflight_evidence_t *evidence,
    bool (*validate)(spaces_codex_executable_report_t *), int64_t timeout_ms,
    char *observed_root, size_t observed_root_capacity
) {
    if (timeout_ms > 40000) return SPACES_CODEX_PREFLIGHT_FAILURE;
    return spaces_claude_code_collect_preflight_evidence_internal(
        executable, evidence, validate, timeout_ms, NULL, false,
        true, observed_root, observed_root_capacity);
}
#endif

static void spaces_worker_handle_claude_code_preflight(
    xpc_session_t peer, xpc_object_t message, spaces_worker_generation_t *generation,
    spaces_codex_enrollment_supervisor_t *supervisor
) {
    __block size_t count = 0; __block bool exact = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1; if (strcmp(key, "operation") != 0) exact = false; return exact;
    });
    const char *operation = xpc_dictionary_get_string(message, "operation");
    if (!exact || count != 1 || operation == NULL
        || strcmp(operation, spaces_worker_claude_code_preflight_operation) != 0
        || spaces_worker_quarantine_active() || generation->stage != SPACES_WORKER_IDLE
        || generation->generation != 0
        || atomic_load_explicit(&generation->control_generation, memory_order_acquire) != 0
        || atomic_load_explicit(&generation->terminal_finishing, memory_order_acquire)) {
        xpc_session_cancel(peer); return;
    }
    spaces_claude_code_preflight_evidence_t evidence;
    spaces_codex_preflight_status_t status = spaces_claude_code_collect_preflight_evidence_for_supervisor(
        supervisor, &evidence);
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) { xpc_session_cancel(peer); return; }
    xpc_dictionary_set_string(reply, "operation", spaces_worker_claude_code_preflight_result_operation);
    if (status == SPACES_CODEX_PREFLIGHT_OK) {
        xpc_dictionary_set_string(reply, "status", "ok");
        xpc_dictionary_set_data(reply, "evidence", &evidence, sizeof(evidence));
    } else xpc_dictionary_set_string(reply, "status",
        status == SPACES_CODEX_PREFLIGHT_UNAVAILABLE ? "unavailable" : "failure");
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply); if (error != NULL) xpc_session_cancel(peer);
}

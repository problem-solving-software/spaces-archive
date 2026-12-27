struct spaces_spawn_wait_request {
    napi_deferred deferred;
    napi_async_work work;
    pid_t pid;
    int status;
    bool observed;
    bool reaped;
    napi_ref promise;
};
typedef struct spaces_spawn_wait_request spaces_spawn_wait_request_t;
static void spaces_spawn_wait_execute(napi_env env, void *data) {
    (void)env;
    spaces_spawn_wait_request_t *request = data;
    request->observed = spaces_spawn_observe_exit_pinned(request->pid);
}
typedef struct {
    void *bytes;
    size_t length;
} spaces_schema_bytes_t;
static bool spaces_schema_file_facts_equal(const struct stat *left, const struct stat *right) {
    return left->st_dev == right->st_dev && left->st_ino == right->st_ino
        && left->st_uid == right->st_uid && left->st_gid == right->st_gid
        && left->st_mode == right->st_mode && left->st_nlink == right->st_nlink
        && left->st_size == right->st_size
        && left->st_mtimespec.tv_sec == right->st_mtimespec.tv_sec
        && left->st_mtimespec.tv_nsec == right->st_mtimespec.tv_nsec;
}
static bool spaces_discovery_take_schema_evidence(
    const spaces_discovery_custody_t *custody,
    spaces_schema_bytes_t output[SPACES_DIAGNOSTIC_SCHEMA_COUNT]
) {
    if (custody->diagnostic) {
        spaces_codex_discovery_body_bytes_t diagnostic_output[SPACES_DIAGNOSTIC_SCHEMA_COUNT] = {0};
        bool taken = spaces_codex_discovery_diagnostic_bridge_take(
            &custody->diagnostic_bridge, diagnostic_output);
        if (!taken) return false;
        for (size_t index = 0; index < SPACES_DIAGNOSTIC_SCHEMA_COUNT; index += 1) {
            output[index].bytes = diagnostic_output[index].bytes;
            output[index].length = diagnostic_output[index].length;
        }
        return true;
    }
    struct stat current_root;
    struct stat current_codex;
    struct stat current_schemas;
    if (custody->mode != SPACES_SPAWN_DISCOVERY_SCHEMA
        || custody->root_fd < 0 || custody->codex_fd < 0 || custody->schemas_fd < 0
        || fstat(custody->root_fd, &current_root) != 0
        || fstat(custody->codex_fd, &current_codex) != 0
        || fstat(custody->schemas_fd, &current_schemas) != 0
        || !spaces_discovery_directory_identity_matches(&current_root, &custody->root_stat)
        || !spaces_discovery_directory_identity_matches(&current_codex, &custody->codex_stat)
        || !spaces_discovery_directory_identity_matches(&current_schemas, &custody->schemas_stat)) {
        return false;
    }
    for (size_t index = 0; index < SPACES_DISCOVERY_SCHEMA_COUNT; index += 1) {
        int descriptor = openat(
            custody->schemas_fd, spaces_discovery_schema_names[index],
            O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        struct stat before;
        bool valid = descriptor >= 0 && fstat(descriptor, &before) == 0
            && S_ISREG(before.st_mode) && before.st_uid == geteuid()
            && before.st_nlink == 1 && (before.st_mode & 0022) == 0
            && before.st_size > 0
            && (uint64_t)before.st_size <= SPACES_DISCOVERY_MAX_SCHEMA_BYTES
            && before.st_dev == custody->schema_files[index].st_dev
            && before.st_ino == custody->schema_files[index].st_ino;
        if (!valid) {
            if (descriptor >= 0) (void)close(descriptor);
            return false;
        }
        size_t length = (size_t)before.st_size;
        void *bytes = malloc(length);
        if (bytes == NULL) {
            (void)close(descriptor);
            return false;
        }
        size_t offset = 0;
        while (offset < length) {
            ssize_t count = read(descriptor, (char *)bytes + offset, length - offset);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) break;
            offset += (size_t)count;
        }
        char extra;
        ssize_t extra_count;
        do extra_count = read(descriptor, &extra, 1); while (extra_count < 0 && errno == EINTR);
        struct stat after;
        valid = offset == length && extra_count == 0 && fstat(descriptor, &after) == 0
            && spaces_schema_file_facts_equal(&before, &after);
        (void)close(descriptor);
        if (!valid) {
            free(bytes);
            return false;
        }
        output[index].bytes = bytes;
        output[index].length = length;
    }
    return true;
}
static void spaces_spawn_wait_complete(napi_env env, napi_status status, void *data) {
    spaces_spawn_wait_request_t *request = data;
    napi_value result = NULL;
    napi_value exited_value = NULL;
    napi_value code_value = NULL;
    napi_value signal_value = NULL;
    bool settled = false;
    bool evidence_invalid = false;
    spaces_schema_bytes_t schema_bytes[SPACES_DIAGNOSTIC_SCHEMA_COUNT] = {0};
    if (status == 0 && request->observed) {
        spaces_spawn_cancel_browser();
        request->reaped = spaces_spawn_reap_exactly(request->pid, &request->status);
    }
    if (status == 0 && request->observed && request->reaped) {
        const bool diagnostic_schema = spaces_spawn_slot.custody.diagnostic;
        if (spaces_spawn_slot.custody.mode == SPACES_SPAWN_DISCOVERY_SCHEMA
            && !spaces_discovery_take_schema_evidence(
                   &spaces_spawn_slot.custody, schema_bytes)) {
            evidence_invalid = true;
        }
        if (!spaces_spawn_release_slot()) evidence_invalid = true;
        bool exited = WIFEXITED(request->status);
        if (napi_create_object(env, &result) == 0
            && napi_get_boolean(env, exited, &exited_value) == 0
            && napi_create_int32(
                   env, exited ? WEXITSTATUS(request->status) : 0, &code_value) == 0
            && napi_create_int32(
                   env,
                   WIFSIGNALED(request->status) ? WTERMSIG(request->status) : 0,
                   &signal_value) == 0
            && napi_set_named_property(env, result, "exited", exited_value) == 0
            && napi_set_named_property(env, result, "code", code_value) == 0
            && napi_set_named_property(env, result, "signal", signal_value) == 0) {
            static const char *const result_names[SPACES_DIAGNOSTIC_SCHEMA_COUNT] = {
                "schema", "v2Schema", "clientRequests", "clientNotifications",
                "serverNotifications", "initializeResponse"
            };
            bool buffers_ready = !evidence_invalid;
            for (size_t index = 0;
                 buffers_ready && index < (diagnostic_schema
                     ? SPACES_DIAGNOSTIC_SCHEMA_COUNT : SPACES_DISCOVERY_SCHEMA_COUNT)
                    && schema_bytes[index].bytes != NULL;
                 index += 1) {
                napi_value buffer = NULL;
                buffers_ready = napi_create_buffer_copy(
                    env, schema_bytes[index].length, schema_bytes[index].bytes,
                    NULL, &buffer) == 0
                    && napi_set_named_property(env, result, result_names[index], buffer) == 0;
            }
            if (buffers_ready) {
            (void)napi_resolve_deferred(env, request->deferred, result);
            settled = true;
            }
        }
    } else {
        spaces_spawn_fail_stop();
    }
    if (!settled) {
        napi_value code_string = NULL;
        napi_value message = NULL;
        napi_value error = NULL;
        const char *text = evidence_invalid
            ? "SPAWN_SCHEMA_EVIDENCE_INVALID"
            : (request->reaped ? "SPAWN_RESULT_INVALID" : "SPAWN_WAIT_FAILED");
        if (napi_create_string_utf8(env, text, (size_t)-1, &code_string) == 0
            && napi_create_string_utf8(env, text, (size_t)-1, &message) == 0
            && napi_create_error(env, code_string, message, &error) == 0) {
            (void)napi_reject_deferred(env, request->deferred, error);
        } else {
            napi_value undefined = NULL;
            if (napi_get_undefined(env, &undefined) == 0) {
                (void)napi_reject_deferred(env, request->deferred, undefined);
            }
        }
    }
    for (size_t index = 0; index < SPACES_DIAGNOSTIC_SCHEMA_COUNT; index += 1) {
        free(schema_bytes[index].bytes);
    }
    if (spaces_spawn_slot.wait_request == request) {
        spaces_spawn_slot.wait_request = NULL;
        spaces_spawn_slot.wait_started = false;
    }
    if (request->promise != NULL) (void)napi_delete_reference(env, request->promise);
    (void)napi_delete_async_work(env, request->work);
    free(request);
}
static napi_value wait_for_child(napi_env env, napi_callback_info info) {
    pid_t pid = spaces_spawn_resolve_handle(env, info);
    if (pid <= 0) {
        spaces_spawn_throw(env, "SPAWN_HANDLE_INVALID");
        return NULL;
    }
    if (spaces_spawn_slot.wait_started) {
        napi_value existing = NULL;
        if (spaces_spawn_slot.wait_request != NULL
            && spaces_spawn_slot.wait_request->promise != NULL
            && napi_get_reference_value(
                   env, spaces_spawn_slot.wait_request->promise, &existing) == 0
            && existing != NULL) {
            return existing;
        }
        spaces_spawn_throw(env, "SPAWN_WAIT_IN_FLIGHT");
        return NULL;
    }
    spaces_spawn_wait_request_t *request = calloc(1, sizeof(*request));
    if (request == NULL) {
        spaces_spawn_throw(env, "SPAWN_WAIT_FAILED");
        return NULL;
    }
    request->pid = pid;
    napi_value promise = NULL;
    if (napi_create_promise(env, &request->deferred, &promise) != 0) {
        free(request);
        spaces_spawn_throw(env, "SPAWN_WAIT_FAILED");
        return NULL;
    }
    napi_value name = NULL;
    if (napi_create_reference(env, promise, 1, &request->promise) != 0
        || napi_create_string_utf8(env, "SpacesWorkerSpawnWait", (size_t)-1, &name) != 0
        || napi_create_async_work(
               env, NULL, name, spaces_spawn_wait_execute,
               spaces_spawn_wait_complete, request, &request->work) != 0
        || napi_queue_async_work(env, request->work) != 0) {
        napi_value code_string = NULL;
        napi_value message = NULL;
        napi_value error = NULL;
        if (napi_create_string_utf8(env, "SPAWN_WAIT_FAILED", (size_t)-1, &code_string) == 0
            && napi_create_string_utf8(env, "SPAWN_WAIT_FAILED", (size_t)-1, &message) == 0
            && napi_create_error(env, code_string, message, &error) == 0) {
            (void)napi_reject_deferred(env, request->deferred, error);
        } else {
            napi_value undefined = NULL;
            if (napi_get_undefined(env, &undefined) == 0) {
                (void)napi_reject_deferred(env, request->deferred, undefined);
            }
        }
        if (request->promise != NULL) (void)napi_delete_reference(env, request->promise);
        if (request->work != NULL) (void)napi_delete_async_work(env, request->work);
        free(request);
        spaces_spawn_throw(env, "SPAWN_WAIT_FAILED");
        return NULL;
    }
    spaces_spawn_slot.wait_started = true;
    spaces_spawn_slot.wait_request = request;
    return promise;
}

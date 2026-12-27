static bool spaces_spawn_read_uint64(
    napi_env env,
    napi_value object,
    const char *name,
    uint64_t *out
) {
    napi_value field = NULL;
    int type = -1;
    if (napi_get_named_property(env, object, name, &field) != 0) return false;
    if (napi_typeof(env, field, &type) != 0) return false;
    if (type == SPACES_NAPI_BIGINT) {
        bool lossless = false;
        if (napi_get_value_bigint_uint64(env, field, out, &lossless) != 0) return false;
        return lossless;
    }
    if (type != SPACES_NAPI_STRING) return false;
    char digits[21];
    size_t written = 0;
    if (napi_get_value_string_utf8(env, field, digits, sizeof(digits), &written) != 0) {
        return false;
    }
    if (written == 0 || written >= sizeof(digits)) return false;
    if (strlen(digits) != written) return false;
    if (digits[0] == '0' && written != 1) return false;
    uint64_t value = 0;
    for (size_t index = 0; index < written; index += 1) {
        char digit = digits[index];
        if (digit < '0' || digit > '9') return false;
        uint64_t next = value * 10 + (uint64_t)(digit - '0');
        if (next / 10 != value) return false;
        value = next;
    }
    *out = value;
    return true;
}
static bool spaces_spawn_read_path(
    napi_env env,
    napi_value object,
    const char *name,
    char *destination
) {
    napi_value field = NULL;
    size_t written = 0;
    if (napi_get_named_property(env, object, name, &field) != 0) return false;
    if (napi_get_value_string_utf8(env, field, destination, PATH_MAX, &written) != 0) {
        return false;
    }
    if (written == 0 || written >= PATH_MAX) return false;
    if (destination[0] != '/') return false;
    if (strlen(destination) != written) return false;
    return true;
}
static bool spaces_spawn_read_ref(
    napi_env env, napi_value object, const char *name,
    char *destination, size_t capacity, bool optional, bool *present
) {
    napi_value field = NULL;
    int type = -1;
    size_t written = 0;
    if (napi_get_named_property(env, object, name, &field) != 0
        || napi_typeof(env, field, &type) != 0) return false;
    if (type == SPACES_NAPI_UNDEFINED && optional) { *present = false; return true; }
    size_t required = 0;
    if (type != SPACES_NAPI_STRING
        || napi_get_value_string_utf8(env, field, NULL, 0, &required) != 0
        || required == 0 || required >= capacity
        || napi_get_value_string_utf8(env, field, destination, capacity, &written) != 0
        || written == 0 || written >= capacity || strlen(destination) != written) return false;
    *present = true;
    return true;
}
static bool spaces_spawn_read_cdhash(
    napi_env env,
    napi_value identity_object,
    uint8_t *destination
) {
    napi_value field = NULL;
    bool is_typedarray = false;
    int element_type = -1;
    size_t length = 0;
    void *data = NULL;
    if (napi_get_named_property(env, identity_object, "cdhash", &field) != 0) return false;
    if (napi_is_typedarray(env, field, &is_typedarray) != 0 || !is_typedarray) return false;
    if (napi_get_typedarray_info(
            env, field, &element_type, &length, &data, NULL, NULL) != 0) {
        return false;
    }
    if (element_type != SPACES_NAPI_UINT8_ARRAY) return false;
    if (length != SPACES_SPAWN_CDHASH_LENGTH || data == NULL) return false;
    memcpy(destination, data, SPACES_SPAWN_CDHASH_LENGTH);
    return true;
}
static bool spaces_spawn_has_only_properties(
    napi_env env, napi_value object, const char *const *allowed, size_t allowed_count
) {
    napi_value names = NULL;
    uint32_t count = 0;
    /* own enumerable string keys are the accepted request surface; symbols are
     * returned by get_all_property_names and fail the strict UTF-8 name read. */
    if (napi_get_all_property_names(env, object, 1, 2, 1, &names) != 0
        || napi_get_array_length(env, names, &count) != 0) return false;
    for (uint32_t index = 0; index < count; index += 1) {
        napi_value name = NULL;
        char text[PATH_MAX];
        size_t written = 0;
        if (napi_get_element(env, names, index, &name) != 0
            || napi_get_value_string_utf8(env, name, text, sizeof(text), &written) != 0
            || written == 0 || written >= sizeof(text) || strlen(text) != written) return false;
        bool recognized = false;
        for (size_t allowed_index = 0; allowed_index < allowed_count; allowed_index += 1) {
            if (strcmp(text, allowed[allowed_index]) == 0) { recognized = true; break; }
        }
        if (!recognized) return false;
    }
    return true;
}
static int spaces_spawn_reset_signal_state(posix_spawnattr_t *attributes) {
    sigset_t empty_mask;
    sigset_t every_signal;
    if (sigemptyset(&empty_mask) != 0) return EINVAL;
    if (sigfillset(&every_signal) != 0) return EINVAL;
    int result = posix_spawnattr_setsigmask(attributes, &empty_mask);
    if (result != 0) return result;
    return posix_spawnattr_setsigdefault(attributes, &every_signal);
}
static bool spaces_spawn_set_cloexec(int descriptor) {
    int flags = fcntl(descriptor, F_GETFD);
    if (flags < 0) return false;
    return fcntl(descriptor, F_SETFD, flags | FD_CLOEXEC) == 0;
}
#include "codex-diagnostic-fd-runtime.inc"
typedef struct {
    spaces_spawn_image_descriptor_t selected_image;
    const spaces_spawn_image_descriptor_t *image;
    const char *executable;
    spaces_spawn_identity_t identity;
    char path_hint[PATH_MAX], child_home[PATH_MAX], codex_home[PATH_MAX], socket_path[PATH_MAX];
    char workspace[PATH_MAX], model_ref[65], resume_ref[129];
    bool resume_present, diagnostic, provider_governed;
    uint64_t enrollment_generation;
} spaces_spawn_request_t;
static const char *spaces_spawn_parse_request(
    napi_env env, napi_value argument, const spaces_spawn_image_descriptor_t *image,
    spaces_spawn_mode_t mode, spaces_spawn_request_t *request
) {
    memset(request, 0, sizeof(*request));
    request->selected_image = *image; request->image = image;
    request->executable = image->executable;
    bool model_present = false;
    bool execution_profile_present = false;
    napi_value identity_object = NULL;
    /* The local-user probe is admitted on exactly the managed probe's terms: the same three
     * fields, the same pinned image, the same Spaces-owned provider home. It differs only in the
     * argv/environment the launch builds, never in what a caller may supply. */
    if (mode == SPACES_SPAWN_CLAUDE_LOCAL_ACCOUNT_PROBE) mode = SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE;
    if ((mode == SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE || mode == SPACES_SPAWN_CLAUDE_LOGIN)) {
        static const char *const allowed[] = {"pathHint", "identity", "providerHome"};
        if (!spaces_spawn_has_only_properties(env, argument, allowed, 3)) return "SPAWN_REQUEST_INVALID";
    }
    if (mode == SPACES_SPAWN_PROVIDER || mode == SPACES_SPAWN_CODEX_OBSERVER) {
        static const char *const allowed[] = {
            "pathHint", "identity", "providerHome", "executionProfile"
        };
        static const char *const observer_allowed[] = {
            "pathHint", "identity", "providerHome", "executionProfile", "socketPath"
        };
        if (!spaces_spawn_has_only_properties(env, argument,
                mode == SPACES_SPAWN_CODEX_OBSERVER ? observer_allowed : allowed,
                mode == SPACES_SPAWN_CODEX_OBSERVER ? 5 : 4))
            return "SPAWN_REQUEST_INVALID";
        char execution_profile[32] = {0};
        if (!spaces_spawn_read_ref(env, argument, "executionProfile", execution_profile,
                sizeof(execution_profile), true, &execution_profile_present)
            || (execution_profile_present
                && strcmp(execution_profile, "provider_governed") != 0))
            return "SPAWN_REQUEST_INVALID";
        request->provider_governed = execution_profile_present;
        if (mode == SPACES_SPAWN_CODEX_OBSERVER
            && (!request->provider_governed
                || !spaces_spawn_read_path(env, argument, "socketPath", request->socket_path)))
            return "SPAWN_REQUEST_INVALID";
    }
    if (mode != SPACES_SPAWN_PROVIDER && mode != SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE
        && mode != SPACES_SPAWN_CLAUDE_LOGIN) {
        napi_value value = NULL;
        if (napi_get_named_property(env, argument, "diagnostic", &value) == 0) {
            int type = -1;
            if (napi_typeof(env, value, &type) != 0
                || (type != SPACES_NAPI_UNDEFINED && type != SPACES_NAPI_BOOLEAN)
                || (type == SPACES_NAPI_BOOLEAN
                    && napi_get_value_bool(env, value, &request->diagnostic) != 0))
                return "SPAWN_REQUEST_INVALID";
        }
    }
    bool paths_read = (mode == SPACES_SPAWN_PROVIDER || mode == SPACES_SPAWN_CODEX_OBSERVER)
        ? spaces_spawn_read_path(env, argument, "pathHint", request->path_hint)
            && spaces_spawn_read_path(env, argument, "providerHome", request->child_home)
        : mode == SPACES_SPAWN_CLAUDE_CODE
            ? spaces_spawn_read_path(env, argument, "pathHint", request->path_hint)
                && spaces_spawn_read_path(env, argument, "providerHome", request->child_home)
                && spaces_spawn_read_path(env, argument, "workspace", request->workspace)
                && spaces_spawn_read_ref(env, argument, "modelRef", request->model_ref,
                    sizeof(request->model_ref), false, &model_present)
                && spaces_spawn_read_ref(env, argument, "resumeSessionRef", request->resume_ref,
                    sizeof(request->resume_ref), true, &request->resume_present)
            : (mode == SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE || mode == SPACES_SPAWN_CLAUDE_LOGIN)
                ? spaces_spawn_read_path(env, argument, "pathHint", request->path_hint)
                    && spaces_spawn_read_path(env, argument, "providerHome", request->child_home)
            : true;
    if (!paths_read
        || napi_get_named_property(env, argument, "identity", &identity_object) != 0
        || !spaces_spawn_read_cdhash(env, identity_object, request->identity.cdhash)
        || !spaces_spawn_read_uint64(env, identity_object, "device", &request->identity.device)
        || !spaces_spawn_read_uint64(env, identity_object, "inode", &request->identity.inode)
        || !spaces_spawn_read_uint64(env, identity_object, "size", &request->identity.size)
        || !spaces_spawn_read_uint64(env, identity_object, "modificationSeconds",
            &request->identity.modification_seconds)
        || !spaces_spawn_read_uint64(env, identity_object, "modificationNanoseconds",
            &request->identity.modification_nanoseconds)
        || request->identity.modification_nanoseconds >= 1000000000ULL) {
        return "SPAWN_REQUEST_INVALID";
    }
    if (mode == SPACES_SPAWN_PROVIDER || mode == SPACES_SPAWN_CODEX_OBSERVER) {
#if SPACES_WORKER_SPAWN_TEST_SEAM
        request->selected_image.executable = request->path_hint;
        request->image = &request->selected_image;
        request->executable = request->path_hint;
#else
        if (strcmp(request->path_hint, image->executable) != 0) return "SPAWN_PATH_HINT_REJECTED";
#endif
        if (!request->provider_governed && !image->provider_home_is_safe(request->child_home))
            return "SPAWN_PROVIDER_HOME_INVALID";
        if (!request->provider_governed) {
            int written = snprintf(request->codex_home, sizeof(request->codex_home),
                "%s/.codex", request->child_home);
            if (written <= 0 || (size_t)written >= sizeof(request->codex_home))
                return "SPAWN_PROVIDER_HOME_INVALID";
        } else if (!spaces_spawn_claude_code_workspace_is_safe(request->child_home)) {
            return "SPAWN_WORKSPACE_INVALID";
        }
        if (mode == SPACES_SPAWN_CODEX_OBSERVER
            && !spaces_spawn_codex_observer_socket_is_safe(request->socket_path))
            return "SPAWN_REQUEST_INVALID";
    } else if (mode == SPACES_SPAWN_CLAUDE_CODE || (mode == SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE || mode == SPACES_SPAWN_CLAUDE_LOGIN)) {
#if SPACES_WORKER_SPAWN_TEST_SEAM
        request->selected_image.executable = request->path_hint;
        request->image = &request->selected_image;
        request->executable = request->path_hint;
#else
        if (strcmp(request->path_hint, image->executable) != 0
            || memcmp(request->identity.cdhash, image->pinned_cdhash,
                SPACES_SPAWN_CDHASH_LENGTH) != 0) return "SPAWN_PATH_HINT_REJECTED";
#endif
        if ((mode == SPACES_SPAWN_CLAUDE_CODE
                && (!model_present || !spaces_spawn_claude_code_ref_is_safe(request->model_ref, 64)))
            || (mode == SPACES_SPAWN_CLAUDE_CODE && request->resume_present
                && !spaces_spawn_claude_code_ref_is_safe(request->resume_ref, 128)))
            return "SPAWN_REQUEST_INVALID";
        if (!image->provider_home_is_safe(request->child_home))
            return "SPAWN_PROVIDER_HOME_INVALID";
        if (mode == SPACES_SPAWN_CLAUDE_CODE
            && !spaces_spawn_claude_code_workspace_is_safe(request->workspace))
            return "SPAWN_WORKSPACE_INVALID";
    }
    if (mode == SPACES_SPAWN_CLAUDE_LOGIN) {
        // The native supervisor provides this generation when starting the Worker.
        const char *digits = getenv("SPACES_WORKER_GENERATION");
        if (!digits || digits[0] < '1' || digits[0] > '9') return "SPAWN_REQUEST_INVALID";
        uint64_t generation = 0;
        for (size_t index = 0; digits[index]; ++index) {
            if (index >= 20 || digits[index] < '0' || digits[index] > '9')
                return "SPAWN_REQUEST_INVALID";
            uint64_t digit = (uint64_t)(digits[index] - '0');
            if (generation > (UINT64_MAX - digit) / 10) return "SPAWN_REQUEST_INVALID";
            generation = generation * 10 + digit;
        }
        request->enrollment_generation = generation;
    }
    if (request->diagnostic) {
        int flags = fcntl(5, F_GETFD);
        if (flags >= 0
            && (!spaces_spawn_set_cloexec(5) || !spaces_spawn_validate_diagnostic_fd(5))) {
#if !SPACES_WORKER_SPAWN_TEST_SEAM
            return "SPAWN_DIAGNOSTIC_FD_INVALID";
#endif
        }
    }
    return NULL;
}

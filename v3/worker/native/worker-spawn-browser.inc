// Included after handle resolution. N-API state is touched only on the JS thread;
// the background receive owns an independent listener reference and retained seal FD.
typedef struct {
    napi_deferred deferred;
    napi_async_work work;
    spaces_browser_listener_t *listener;
    uint64_t generation;
    pid_t pid;
    spaces_spawn_image_descriptor_t image;
    spaces_spawn_identity_t identity;
    int retained_fd;
    struct stat retained_status;
    bool received;
    uint8_t url[2048];
    size_t length;
} spaces_spawn_browser_request_t;

static bool spaces_spawn_browser_child_check(void *context, pid_t child) {
    spaces_spawn_browser_request_t *request = context;
    return child == request->pid &&
        spaces_spawn_file_facts_match(&request->image, &request->identity,
            request->retained_fd, &request->retained_status) &&
        spaces_spawn_live_image_is_sealed(&request->image, child, &request->identity);
}
static void spaces_spawn_browser_execute(napi_env env, void *context) {
    (void)env;
    spaces_spawn_browser_request_t *request = context;
    request->received = spaces_browser_listener_receive(request->listener, request->pid, 10000,
        spaces_spawn_browser_child_check, request, request->url, &request->length);
}
static void spaces_spawn_browser_request_free(napi_env env, spaces_spawn_browser_request_t *request) {
    if (request->retained_fd >= 0) close(request->retained_fd);
    spaces_browser_listener_release(request->listener);
    if (request->work) napi_delete_async_work(env, request->work);
    volatile uint8_t *bytes = request->url;
    for (size_t index = 0; index < sizeof(request->url); ++index) bytes[index] = 0;
    free(request);
}
static void spaces_spawn_browser_complete(napi_env env, napi_status status, void *context) {
    spaces_spawn_browser_request_t *request = context;
    napi_value value = NULL;
    bool delivered = status == 0 && request->received &&
        spaces_spawn_slot.live && !spaces_spawn_slot.reaped && !spaces_spawn_slot.fenced &&
        !spaces_spawn_slot.browser_cancelled && spaces_spawn_slot.browser == request->listener &&
        spaces_spawn_slot.generation == request->generation &&
        napi_create_buffer_copy(env, request->length, request->url, NULL, &value) == 0;
    if (delivered) {
        napi_resolve_deferred(env, request->deferred, value);
    } else {
        napi_value message = NULL;
        if (napi_create_string_utf8(env, "CLAUDE_BROWSER_REQUEST_UNAVAILABLE", (size_t)-1, &message) == 0 &&
            napi_create_error(env, NULL, message, &value) == 0) {
            napi_reject_deferred(env, request->deferred, value);
        } else if (napi_get_undefined(env, &value) == 0) {
            napi_reject_deferred(env, request->deferred, value);
        }
    }
    spaces_spawn_browser_request_free(env, request);
}
static napi_value take_claude_code_browser_request(napi_env env, napi_callback_info info) {
    pid_t pid = spaces_spawn_resolve_handle(env, info);
    if (pid <= 0 || !spaces_spawn_slot.browser || spaces_spawn_slot.browser_requested ||
        spaces_spawn_slot.browser_cancelled || spaces_spawn_slot.browser_image_fd < 0) {
        spaces_spawn_throw(env, "CLAUDE_BROWSER_REQUEST_UNAVAILABLE");
        return NULL;
    }
    spaces_spawn_browser_request_t *request = calloc(1, sizeof(*request));
    if (!request) { spaces_spawn_throw(env, "CLAUDE_BROWSER_REQUEST_UNAVAILABLE"); return NULL; }
    request->retained_fd = -1;
    request->listener = spaces_spawn_slot.browser;
    spaces_browser_listener_retain(request->listener);
    request->generation = spaces_spawn_slot.generation;
    request->pid = pid;
    request->identity = spaces_spawn_slot.browser_identity;
    request->image = *spaces_spawn_claude_code_image();
    request->retained_status = spaces_spawn_slot.browser_image_status;
    request->retained_fd = fcntl(spaces_spawn_slot.browser_image_fd, F_DUPFD_CLOEXEC, 0);
    napi_value name = NULL, promise = NULL;
    if (request->retained_fd < 0 ||
        napi_create_string_utf8(env, "SpacesClaudeBrowserRequest", (size_t)-1, &name) != 0 ||
        napi_create_promise(env, &request->deferred, &promise) != 0 ||
        napi_create_async_work(env, NULL, name, spaces_spawn_browser_execute,
            spaces_spawn_browser_complete, request, &request->work) != 0 ||
        napi_queue_async_work(env, request->work) != 0) {
        spaces_spawn_browser_request_free(env, request);
        spaces_spawn_throw(env, "CLAUDE_BROWSER_REQUEST_UNAVAILABLE");
        return NULL;
    }
    spaces_spawn_slot.browser_requested = true;
    return promise;
}

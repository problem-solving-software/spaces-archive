#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <poll.h>

typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int32_t napi_status;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);

extern napi_status napi_get_cb_info(
    napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
extern napi_status napi_get_value_int32(napi_env, napi_value, int32_t *);
extern napi_status napi_create_int32(napi_env, int32_t, napi_value *);
extern napi_status napi_create_function(
    napi_env, const char *, size_t, napi_callback, void *, napi_value *);
extern napi_status napi_set_named_property(napi_env, napi_value, const char *, napi_value);

enum {
    NATIVE_HOST_BRIDGE_DESCRIPTOR = 3,
    NATIVE_HOST_LOCK_DESCRIPTOR = 4,
    NATIVE_HOST_CONTROL_DESCRIPTOR = 5,
};

static napi_value set_close_on_exec(napi_env env, napi_callback_info info) {
    size_t argument_count = 1;
    napi_value argument;
    int32_t descriptor = -1;
    int32_t result = EINVAL;
    napi_value encoded_result = NULL;

    if (napi_get_cb_info(env, info, &argument_count, &argument, NULL, NULL) == 0 &&
        argument_count == 1 &&
        napi_get_value_int32(env, argument, &descriptor) == 0 &&
        (descriptor == NATIVE_HOST_BRIDGE_DESCRIPTOR ||
         descriptor == NATIVE_HOST_LOCK_DESCRIPTOR ||
         descriptor == NATIVE_HOST_CONTROL_DESCRIPTOR)) {
        result = fcntl(descriptor, F_SETFD, FD_CLOEXEC) == 0 ? 0 : errno;
    }
    (void)napi_create_int32(env, result, &encoded_result);
    return encoded_result;
}

static napi_value clear_socket_timeouts(napi_env env, napi_callback_info info) {
    size_t argument_count = 1;
    napi_value argument;
    int32_t descriptor = -1;
    int32_t result = EINVAL;
    napi_value encoded_result = NULL;

    if (napi_get_cb_info(env, info, &argument_count, &argument, NULL, NULL) == 0 &&
        argument_count == 1 &&
        napi_get_value_int32(env, argument, &descriptor) == 0 &&
        (descriptor == NATIVE_HOST_BRIDGE_DESCRIPTOR ||
         descriptor == NATIVE_HOST_CONTROL_DESCRIPTOR)) {
        struct timeval timeout = {0, 0};
        if (setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == 0 &&
            setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) == 0) {
            result = 0;
        } else {
            result = errno;
        }
    }
    (void)napi_create_int32(env, result, &encoded_result);
    return encoded_result;
}

/* Poll without reading: queued protocol bytes must remain for the lane reader. */
static napi_value poll_descriptor(napi_env env, napi_callback_info info) {
    size_t argument_count = 1;
    napi_value argument;
    int32_t descriptor = -1;
    int32_t result = 2;
    napi_value encoded_result = NULL;
    if (napi_get_cb_info(env, info, &argument_count, &argument, NULL, NULL) == 0 &&
        argument_count == 1 && napi_get_value_int32(env, argument, &descriptor) == 0 &&
        (descriptor == NATIVE_HOST_BRIDGE_DESCRIPTOR ||
         descriptor == NATIVE_HOST_CONTROL_DESCRIPTOR)) {
        struct pollfd state = { .fd = descriptor, .events = POLLIN, .revents = 0 };
        const int polled = poll(&state, 1, 0);
        if (polled == 0) result = 0;
        else if (polled > 0 && (state.revents & POLLHUP) != 0) result = 1;
        else if (polled > 0 && (state.revents & (POLLERR | POLLNVAL)) != 0) result = 2;
        else if (polled > 0) result = 0;
    }
    (void)napi_create_int32(env, result, &encoded_result);
    return encoded_result;
}

__attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    napi_value function = NULL;
    if (napi_create_function(
            env, "setCloseOnExec", (size_t)-1, set_close_on_exec, NULL, &function) != 0) {
        return NULL;
    }
    if (napi_set_named_property(env, exports, "setCloseOnExec", function) != 0) {
        return NULL;
    }
    function = NULL;
    if (napi_create_function(
            env, "clearSocketTimeouts", (size_t)-1, clear_socket_timeouts, NULL, &function) != 0) {
        return NULL;
    }
    if (napi_set_named_property(env, exports, "clearSocketTimeouts", function) != 0) {
        return NULL;
    }
    function = NULL;
    if (napi_create_function(env, "pollDescriptor", (size_t)-1, poll_descriptor, NULL, &function) != 0) return NULL;
    if (napi_set_named_property(env, exports, "pollDescriptor", function) != 0) return NULL;
    return exports;
}

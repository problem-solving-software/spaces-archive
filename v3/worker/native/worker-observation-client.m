#import <Foundation/Foundation.h>
#import "worker-observation-submit.h"
#include <stdbool.h>
#include <stdint.h>

// Deliberately small stable N-API surface; no Node headers or runtime-linked ABI.
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int32_t napi_status;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
extern napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
extern napi_status napi_is_typedarray(napi_env, napi_value, bool *);
extern napi_status napi_get_typedarray_info(napi_env, napi_value, int *, size_t *, void **, napi_value *, size_t *);
extern napi_status napi_throw_error(napi_env, const char *, const char *);
extern napi_status napi_create_int32(napi_env, int32_t, napi_value *);
extern napi_status napi_create_function(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
extern napi_status napi_set_named_property(napi_env, napi_value, const char *, napi_value);

static napi_value submitObservation(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 2, length = 0, offset = 0;
        napi_value args[2] = {NULL, NULL}, backing = NULL, output = NULL;
        bool isTypedArray = false;
        int type = -1, status = 1;
        void *bytes = NULL;
        if (napi_get_cb_info(env, info, &count, args, NULL, NULL) == 0 && count == 1 &&
            napi_is_typedarray(env, args[0], &isTypedArray) == 0 && isTypedArray &&
            napi_get_typedarray_info(env, args[0], &type, &length, &bytes, &backing, &offset) == 0 &&
            type == 1 && bytes && length >= 83 && length <= 1489) {
            const uint8_t *header = bytes;
            // Same version/length gate as the submit path: v1 83-1488, v2 84-1489.
            bool versionOne = header[0] == 1 && length <= 1488;
            bool versionTwo = header[0] == 2 && length >= 84;
            if ((versionOne || versionTwo) && header[1] == 0 && header[2] == 32) {
                status = SpacesWorkerSubmitObservation([NSData dataWithBytes:bytes length:length]);
            }
        }
        if (napi_create_int32(env, status, &output) != 0) {
            napi_throw_error(env, NULL, "OBSERVATION_NATIVE_RESULT_UNAVAILABLE");
            return NULL;
        }
        return output;
    }
}

__attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    napi_value function = NULL;
    if (napi_create_function(env, "submitObservation", (size_t)-1, submitObservation, NULL, &function) != 0 ||
        napi_set_named_property(env, exports, "submitObservation", function) != 0) {
        napi_throw_error(env, NULL, "OBSERVATION_NATIVE_INITIALIZATION_UNAVAILABLE");
        return NULL;
    }
    return exports;
}

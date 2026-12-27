#include "HostAgentPresenceClient.h"

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <dispatch/dispatch.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <xpc/xpc.h>

static const char *service_name = "dev.spaceskit.Spaces.host-agent.presence";
static const char *host_identifier = "dev.spaceskit.Spaces.host-agent";
static const char *method_name = "prepareHarnessAuthenticationPresence";

typedef struct {
    dispatch_semaphore_t completed;
    atomic_uint references;
    bool success;
} presence_reply_t;

static void release_reply(presence_reply_t *reply) {
    if (atomic_fetch_sub_explicit(&reply->references, 1, memory_order_acq_rel) == 1) {
        free(reply);
    }
}

static bool exact_success(xpc_object_t reply) {
    if (!reply || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool keys = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count++;
        keys = !strcmp(key, "success") && xpc_get_type(value) == XPC_TYPE_BOOL;
        return keys;
    });
    return keys && count == 1 && xpc_dictionary_get_bool(reply, "success");
}

static bool copy_self_cdhash(uint8_t candidate[20]) {
    SecCodeRef code = NULL; CFDictionaryRef info = NULL;
    bool ok = SecCodeCopySelf(kSecCSDefaultFlags, &code) == errSecSuccess &&
        SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) == errSecSuccess;
    CFTypeRef hash = info ? CFDictionaryGetValue(info, kSecCodeInfoUnique) : NULL;
    ok = ok && hash && CFGetTypeID(hash) == CFDataGetTypeID() && CFDataGetLength((CFDataRef)hash) == 20;
    if (ok) memcpy(candidate, CFDataGetBytePtr((CFDataRef)hash), 20);
    if (info) CFRelease(info);
    if (code) CFRelease(code);
    return ok;
}

bool spaces_prepare_harness_authentication_presence(
    const char *session_uid, const char *principal_uid, const char *client_uid,
    const uint8_t request_sha256[32]
) {
    if (!session_uid || !session_uid[0] || !principal_uid || !principal_uid[0]
        || !request_sha256 || (client_uid && !client_uid[0])) return false;
    uint8_t candidate_cdhash[20];
    if (!copy_self_cdhash(candidate_cdhash)) return false;
    xpc_rich_error_t error = NULL;
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        host_identifier, &error
    );
    if (!requirement) return false;
    xpc_session_t session = xpc_session_create_mach_service(
        service_name, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
        XPC_SESSION_CREATE_INACTIVE, &error
    );
    if (!session) {
        xpc_release(requirement);
        return false;
    }
    xpc_session_set_cancel_handler(session, ^(xpc_rich_error_t reason) { (void)reason; });
    xpc_session_set_peer_requirement(session, requirement);
    xpc_release(requirement);
    if (!xpc_session_activate(session, &error)) {
        xpc_release(session);
        return false;
    }
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "method", method_name);
    xpc_dictionary_set_string(message, "session_uid", session_uid);
    xpc_dictionary_set_string(message, "principal_uid", principal_uid);
    if (client_uid) xpc_dictionary_set_string(message, "client_uid", client_uid);
    xpc_dictionary_set_data(message, "request_sha256", request_sha256, 32);
    xpc_dictionary_set_data(message, "candidate_cdhash", candidate_cdhash, 20);
    presence_reply_t *reply = calloc(1, sizeof(*reply));
    if (!reply) {
        xpc_release(message);
        xpc_session_cancel(session);
        xpc_release(session);
        return false;
    }
    reply->completed = dispatch_semaphore_create(0);
    atomic_init(&reply->references, 2);
    xpc_session_send_message_with_reply_async(
        session, message, ^(xpc_object_t response, xpc_rich_error_t reason) {
            reply->success = !reason && exact_success(response);
            dispatch_semaphore_signal(reply->completed);
            release_reply(reply);
        }
    );
    xpc_release(message);
    bool success = dispatch_semaphore_wait(
        reply->completed, dispatch_time(DISPATCH_TIME_NOW, 65 * NSEC_PER_SEC)
    ) == 0 && reply->success;
    release_reply(reply);
    xpc_session_cancel(session);
    xpc_release(session);
    return success;
}

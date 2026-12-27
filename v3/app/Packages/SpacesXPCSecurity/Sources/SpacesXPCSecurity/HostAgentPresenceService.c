#include "HostAgentPresenceService.h"

#include "HostAgentPresencePeer.h"
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <dispatch/dispatch.h>
#include <stdlib.h>
#include <stdatomic.h>
#include <string.h>
#include <unistd.h>
#include <xpc/xpc.h>

static const char *service_name = "dev.spaceskit.Spaces.host-agent.presence";
static const char *ui_identifier = "dev.spaceskit.Spaces.mac";
static const char *method_name = "prepareHarnessAuthenticationPresence";

typedef struct {
    xpc_listener_t listener;
    dispatch_queue_t queue;
    dispatch_semaphore_t stopped;
    atomic_bool closing;
    atomic_bool disconnected;
    char team_identifier[129];
    spaces_presence_prepare_handler_t prepare;
    spaces_presence_disconnect_handler_t disconnect;
    void *context;
} presence_service_t;

static bool copy_self_team_identifier(char destination[129]) {
    SecCodeRef code = NULL;
    CFDictionaryRef info = NULL;
    OSStatus status = SecCodeCopySelf(kSecCSDefaultFlags, &code);
    if (status == errSecSuccess) status = SecCodeCopySigningInformation(
        code, kSecCSSigningInformation, &info
    );
    bool ok = status == errSecSuccess && info;
    if (ok) {
        CFTypeRef value = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
        ok = !value || (CFGetTypeID(value) == CFStringGetTypeID()
            && CFStringGetCString(
                (CFStringRef)value, destination, 129, kCFStringEncodingUTF8
            ));
    }
    if (info) CFRelease(info);
    if (code) CFRelease(code);
    return ok;
}

static bool exact_keys(xpc_object_t message) {
    __block bool valid = true;
    __block size_t count = 0;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count++;
        bool string_value = (!strcmp(key, "method") || !strcmp(key, "session_uid")
            || !strcmp(key, "principal_uid")) && xpc_get_type(value) == XPC_TYPE_STRING;
        bool client_value = !strcmp(key, "client_uid") && xpc_get_type(value) == XPC_TYPE_STRING;
        bool digest_value = !strcmp(key, "request_sha256")
            && xpc_get_type(value) == XPC_TYPE_DATA;
        bool candidate_value = !strcmp(key, "candidate_cdhash") && xpc_get_type(value) == XPC_TYPE_DATA;
        if (!string_value && !client_value && !digest_value && !candidate_value) valid = false;
        return valid;
    });
    return valid && (count == 5 || count == 6);
}

static void send_boolean(xpc_session_t peer, xpc_object_t request, bool success) {
    xpc_object_t reply = xpc_dictionary_create_reply(request);
    if (!reply) return;
    xpc_dictionary_set_bool(reply, "success", success);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error) xpc_session_cancel(peer);
}

static void handle_message(presence_service_t *service, xpc_session_t peer, xpc_object_t message) {
    if (xpc_get_type(message) != XPC_TYPE_DICTIONARY) return;
    if (atomic_load_explicit(&service->closing,memory_order_acquire)) {
        send_boolean(peer,message,false); return;
    }
    if (!exact_keys(message)) { send_boolean(peer, message, false); return; }
    bool success = false;
    size_t digest_length = 0;
    size_t candidate_length = 0;
    const uint8_t *request_digest = xpc_dictionary_get_data(
        message, "request_sha256", &digest_length
    );
    const uint8_t *candidate_cdhash = xpc_dictionary_get_data(
        message, "candidate_cdhash", &candidate_length
    );
    const char *method = xpc_dictionary_get_string(message, "method");
    const char *session = xpc_dictionary_get_string(message, "session_uid");
    const char *principal = xpc_dictionary_get_string(message, "principal_uid");
    const char *client = xpc_dictionary_get_string(message, "client_uid");
    uint8_t peer_digest[32] = {0};
    if (method && strcmp(method, method_name) == 0 && session && principal
        && request_digest && digest_length == 32
        && candidate_cdhash && candidate_length == 20
        && spaces_copy_presence_peer_digest(message, ui_identifier, service->team_identifier,
            candidate_cdhash, peer_digest)) {
        success = service->prepare(
            service->context, session, principal, client, request_digest, peer_digest
        );
    }
    send_boolean(peer, message, success);
}

void *spaces_host_agent_presence_service_start(
    spaces_presence_prepare_handler_t prepare,
    spaces_presence_disconnect_handler_t disconnect,
    void *context
) {
    if (!prepare || !disconnect) return NULL;
    presence_service_t *service = calloc(1, sizeof(*service));
    if (!service) return NULL;
    if (!copy_self_team_identifier(service->team_identifier)) {
        free(service);
        return NULL;
    }
    service->prepare = prepare; service->disconnect = disconnect; service->context = context;
    service->queue=dispatch_queue_create(
        "dev.spaceskit.host-agent.presence",DISPATCH_QUEUE_SERIAL);
    service->stopped=dispatch_semaphore_create(0);
    atomic_init(&service->closing,false); atomic_init(&service->disconnected,false);
    xpc_rich_error_t error = NULL;
    service->listener = xpc_listener_create(
        service_name, service->queue,
        XPC_LISTENER_CREATE_INACTIVE, ^(xpc_session_t peer) {
            // Listener admission does not install the per-message session policy.
            // Incoming sessions activate only after this callback returns.
            xpc_rich_error_t peer_error = NULL;
            xpc_peer_requirement_t peer_requirement =
                xpc_peer_requirement_create_team_identity(ui_identifier, &peer_error);
            if (!peer_requirement) {
                if (peer_error) xpc_release(peer_error);
                xpc_session_cancel(peer);
                return;
            }
            xpc_session_set_peer_requirement(peer, peer_requirement);
            xpc_release(peer_requirement);
            xpc_session_set_cancel_handler(peer, ^(xpc_rich_error_t reason) {
                (void)reason;
            });
            xpc_session_set_incoming_message_handler(peer, ^(xpc_object_t message) {
                handle_message(service, peer, message);
            });
        }, &error
    );
    if (!service->listener) { free(service); return NULL; }
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        ui_identifier, &error
    );
    if (!requirement) { xpc_release(service->listener); free(service); return NULL; }
    xpc_listener_set_peer_requirement(service->listener, requirement);
    xpc_release(requirement);
    if (!xpc_listener_activate(service->listener, &error)) {
        xpc_release(service->listener); free(service); return NULL;
    }
    return service;
}

void spaces_host_agent_presence_service_cancel(void *opaque) {
    presence_service_t *service = opaque;
    if (!service) return;
    if (atomic_exchange_explicit(&service->closing,true,memory_order_acq_rel)) {
        dispatch_semaphore_wait(service->stopped,DISPATCH_TIME_FOREVER);
        dispatch_semaphore_signal(service->stopped); return;
    }
    if (service->listener) xpc_listener_cancel(service->listener);
    dispatch_sync(service->queue, ^{});
    if (service->listener) xpc_release(service->listener);
    if (!atomic_exchange_explicit(&service->disconnected,true,memory_order_acq_rel))
        service->disconnect(service->context);
    dispatch_semaphore_signal(service->stopped);
}

#if DEBUG
typedef struct { atomic_uint disconnects; atomic_bool callback_completed; } lifetime_context_t;
static void lifetime_disconnect(void *opaque) {
    lifetime_context_t *context=opaque;
    atomic_fetch_add_explicit(&context->disconnects,1,memory_order_relaxed);
}
bool spaces_host_agent_presence_service_lifetime_for_testing(uint32_t concurrent_stops) {
    if (!concurrent_stops) return false;
    lifetime_context_t context; atomic_init(&context.disconnects,0);
    atomic_init(&context.callback_completed,false);
    lifetime_context_t *state=&context;
    presence_service_t *service=calloc(1,sizeof(*service)); if (!service) return false;
    service->queue=dispatch_queue_create("dev.spaceskit.presence-lifetime-test",DISPATCH_QUEUE_SERIAL);
    service->stopped=dispatch_semaphore_create(0); service->disconnect=lifetime_disconnect;
    service->context=state; atomic_init(&service->closing,false);
    atomic_init(&service->disconnected,false);
    dispatch_async(service->queue,^{ usleep(20000);
        atomic_store_explicit(&state->callback_completed,true,memory_order_release); });
    dispatch_apply(concurrent_stops,dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^(size_t index) {
        (void)index; spaces_host_agent_presence_service_cancel(service);
    });
    return atomic_load_explicit(&state->callback_completed,memory_order_acquire)
        && atomic_load_explicit(&state->disconnects,memory_order_relaxed)==1
        && atomic_load_explicit(&service->closing,memory_order_acquire);
}
#endif

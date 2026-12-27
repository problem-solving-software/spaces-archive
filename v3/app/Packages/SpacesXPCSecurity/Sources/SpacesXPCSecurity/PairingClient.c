#include "include/SpacesPairingClient.h"
#include <dispatch/dispatch.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <xpc/xpc.h>

static const char *service_name = "dev.spaceskit.Spaces.host-agent.pairing";
static const char *host_identifier = "dev.spaceskit.Spaces.host-agent";

typedef struct pairing_client {
    xpc_session_t session; dispatch_queue_t queue; pthread_mutex_t lock;
    atomic_uint references; atomic_bool closing; bool pending;
    atomic_bool notified;
    spaces_pairing_client_qr_handler_t qr; spaces_pairing_client_transcript_handler_t transcript; spaces_pairing_client_approval_handler_t approval; spaces_pairing_client_close_handler_t close; void *context;
    spaces_pairing_client_release_handler_t release;
} pairing_client_t;
static void retain_client(pairing_client_t *c) { atomic_fetch_add(&c->references, 1); }
static void release_client(pairing_client_t *c) { if (atomic_fetch_sub(&c->references, 1) == 1) { if (c->release) c->release(c->context); xpc_release(c->session); dispatch_release(c->queue); pthread_mutex_destroy(&c->lock); free(c); } }
static bool valid_reply(xpc_object_t reply, const uint8_t **qr, size_t *length, bool *success) {
    if (!reply || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return false;
    xpc_object_t value = xpc_dictionary_get_value(reply, "success");
    if (!value || xpc_get_type(value) != XPC_TYPE_BOOL) return false;
    *success = xpc_dictionary_get_bool(reply, "success");
    if (!*success) return xpc_dictionary_get_count(reply) == 1;
    xpc_object_t data = xpc_dictionary_get_value(reply, "qr");
    if (!data || xpc_get_type(data) != XPC_TYPE_DATA || xpc_dictionary_get_count(reply) != 2) return false;
    *length = xpc_data_get_length(data); if (*length == 0 || *length > 65535) return false;
    *qr = xpc_data_get_bytes_ptr(data); return *qr != NULL;
}
static void notify_closed(pairing_client_t *c) { if (!atomic_exchange(&c->notified, true) && c->close) c->close(c->context); }
static void cancellation_handler(pairing_client_t *c) { atomic_store(&c->closing, true); notify_closed(c); release_client(c); }
static bool valid_uid(const char *uid) { if (!uid || strncmp(uid, "prc_", 4) != 0 || strlen(uid) != 36 || uid[16] != '7') return false; if (uid[20] != '8' && uid[20] != '9' && uid[20] != 'a' && uid[20] != 'b') return false; for (size_t i = 4; i < 36; ++i) { if (i == 16 || i == 20) continue; if (!((uid[i] >= '0' && uid[i] <= '9') || (uid[i] >= 'a' && uid[i] <= 'f'))) return false; } return true; }
static bool valid_transcript_reply(xpc_object_t reply, const uint8_t **bytes, size_t *length, bool *success) {
    if (!reply || xpc_get_type(reply) != XPC_TYPE_DICTIONARY || xpc_dictionary_get_count(reply) < 1) return false;
    xpc_object_t value = xpc_dictionary_get_value(reply, "success"); if (!value || xpc_get_type(value) != XPC_TYPE_BOOL) return false;
    *success = xpc_dictionary_get_bool(reply, "success"); if (!*success) return xpc_dictionary_get_count(reply) == 1;
    xpc_object_t data = xpc_dictionary_get_value(reply, "transcript"); if (!data || xpc_get_type(data) != XPC_TYPE_DATA || xpc_dictionary_get_count(reply) != 2) return false;
    *length = xpc_data_get_length(data); if (*length > 16384) return false; *bytes = xpc_data_get_bytes_ptr(data); return *length == 0 || *bytes != NULL;
}
static bool valid_approval_reply(xpc_object_t reply, bool *success) {
    if (!reply || xpc_get_type(reply) != XPC_TYPE_DICTIONARY || xpc_dictionary_get_count(reply) != 1) return false;
    xpc_object_t value = xpc_dictionary_get_value(reply, "success");
    if (!value || xpc_get_type(value) != XPC_TYPE_BOOL) return false;
    *success = xpc_dictionary_get_bool(reply, "success"); return true;
}

void *spaces_pairing_client_start(spaces_pairing_client_qr_handler_t qr, spaces_pairing_client_transcript_handler_t transcript, spaces_pairing_client_approval_handler_t approval, spaces_pairing_client_close_handler_t close, spaces_pairing_client_release_handler_t release, void *context) {
    if (!qr || !transcript || !approval || !close || !release) { if (release) release(context); return NULL; } pairing_client_t *c = calloc(1, sizeof(*c)); if (!c) { release(context); return NULL; }
    c->queue = dispatch_queue_create("dev.spaceskit.pairing.client", DISPATCH_QUEUE_SERIAL); pthread_mutex_init(&c->lock, NULL);
    atomic_init(&c->references, 1); atomic_init(&c->closing, false); atomic_init(&c->notified, false); c->qr = qr; c->transcript = transcript; c->approval = approval; c->close = close; c->release = release; c->context = context;
    xpc_rich_error_t error = NULL; xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(host_identifier, &error);
    if (error) xpc_release(error); error = NULL;
    if (!requirement) { release(context); dispatch_release(c->queue); pthread_mutex_destroy(&c->lock); free(c); return NULL; }
    c->session = xpc_session_create_mach_service(service_name, c->queue, XPC_SESSION_CREATE_INACTIVE, &error);
    if (error) xpc_release(error); error = NULL;
    if (!c->session) { xpc_release(requirement); release(context); dispatch_release(c->queue); pthread_mutex_destroy(&c->lock); free(c); return NULL; }
    xpc_session_set_peer_requirement(c->session, requirement); xpc_release(requirement);
    retain_client(c); xpc_session_set_cancel_handler(c->session, ^(xpc_rich_error_t reason) { (void)reason; cancellation_handler(c); });
    if (!xpc_session_activate(c->session, &error)) { if (error) xpc_release(error); xpc_session_cancel(c->session); release_client(c); return NULL; }
    return c;
}

bool spaces_pairing_client_begin(void *opaque, uint32_t ttl_ms) {
    pairing_client_t *c = opaque; if (!c || ttl_ms == 0 || ttl_ms > 600000 || atomic_load(&c->closing)) return false;
    pthread_mutex_lock(&c->lock); if (c->pending || atomic_load(&c->closing)) { pthread_mutex_unlock(&c->lock); return false; }
    c->pending = true; retain_client(c); pthread_mutex_unlock(&c->lock);
    dispatch_async(c->queue, ^{
        if (atomic_load(&c->closing)) { pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock); release_client(c); return; }
        xpc_object_t message = xpc_dictionary_create_empty(); xpc_dictionary_set_string(message, "method", "beginPairing"); xpc_dictionary_set_uint64(message, "ttl_ms", ttl_ms);
        retain_client(c); xpc_session_send_message_with_reply_async(c->session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
            const uint8_t *bytes = NULL; size_t length = 0; bool success = false;
            bool valid = !error && valid_reply(reply, &bytes, &length, &success);
            pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock);
            bool was_closing = atomic_load(&c->closing);
            if (!valid || !success) atomic_store(&c->closing, true);
            if (valid && !was_closing) c->qr(c->context, bytes, length, success);
            if (!valid || !success) xpc_session_cancel(c->session); release_client(c);
        }); xpc_release(message); release_client(c);
    }); return true;
}
bool spaces_pairing_client_read_transcript(void *opaque, const char *ceremony_uid) {
    pairing_client_t *c = opaque; if (!c || !valid_uid(ceremony_uid) || atomic_load(&c->closing)) return false;
    pthread_mutex_lock(&c->lock); if (c->pending || atomic_load(&c->closing)) { pthread_mutex_unlock(&c->lock); return false; }
    c->pending = true; retain_client(c); pthread_mutex_unlock(&c->lock);
    xpc_object_t message = xpc_dictionary_create_empty();
    if (!message) { pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock); release_client(c); return false; }
    xpc_dictionary_set_string(message, "method", "readPairingTranscript"); xpc_dictionary_set_string(message, "pairing_ceremony_uid", ceremony_uid);
    dispatch_async(c->queue, ^{
        if (atomic_load(&c->closing)) { pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock); xpc_release(message); release_client(c); return; }
        retain_client(c); xpc_session_send_message_with_reply_async(c->session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
            const uint8_t *bytes = NULL; size_t length = 0; bool success = false; bool valid = !error && valid_transcript_reply(reply, &bytes, &length, &success);
            pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock);
            bool was_closing = atomic_load(&c->closing); if (!valid || !success) atomic_store(&c->closing, true);
            if (valid && !was_closing) c->transcript(c->context, bytes, length, success);
            if (!valid || !success) xpc_session_cancel(c->session); release_client(c);
        }); xpc_release(message); release_client(c);
    }); return true;
}
bool spaces_pairing_client_approve(void *opaque, const char *ceremony_uid, const uint8_t *digest, size_t length) {
    pairing_client_t *c = opaque;
    if (!c || !valid_uid(ceremony_uid) || !digest || length != 32 || atomic_load(&c->closing)) return false;
    char uid[37]; uint8_t copied_digest[32];
    memcpy(uid, ceremony_uid, sizeof(uid)); memcpy(copied_digest, digest, sizeof(copied_digest));
    pthread_mutex_lock(&c->lock); if (c->pending || atomic_load(&c->closing)) { pthread_mutex_unlock(&c->lock); return false; }
    c->pending = true; retain_client(c); pthread_mutex_unlock(&c->lock);
    xpc_object_t message = xpc_dictionary_create_empty();
    if (!message) { pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock); release_client(c); return false; }
    xpc_dictionary_set_string(message, "method", "approvePairing"); xpc_dictionary_set_string(message, "pairing_ceremony_uid", uid);
    xpc_dictionary_set_data(message, "displayed_transcript_sha256", copied_digest, sizeof(copied_digest));
    dispatch_async(c->queue, ^{
        if (atomic_load(&c->closing)) { xpc_release(message); pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock); release_client(c); return; }
        retain_client(c); xpc_session_send_message_with_reply_async(c->session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
            bool success = false; bool valid = !error && valid_approval_reply(reply, &success);
            pthread_mutex_lock(&c->lock); c->pending = false; pthread_mutex_unlock(&c->lock);
            bool was_closing = atomic_load(&c->closing); if (!valid || !success) atomic_store(&c->closing, true);
            if (valid && !was_closing) c->approval(c->context, success);
            if (!valid || !success) xpc_session_cancel(c->session); release_client(c);
        }); xpc_release(message); release_client(c);
    }); return true;
}
void spaces_pairing_client_close(void *opaque) { pairing_client_t *c = opaque; if (!c) return; atomic_store(&c->closing, true); retain_client(c); dispatch_async(c->queue, ^{ xpc_session_cancel(c->session); release_client(c); }); release_client(c); }

#if DEBUG
#include "PairingClientTesting.inc"
#endif

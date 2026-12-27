#ifndef SPACES_PAIRING_CLIENT_H
#define SPACES_PAIRING_CLIENT_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// Payload is borrowed for the callback duration. Copy it if it must be retained.
typedef void (*spaces_pairing_client_qr_handler_t)(void *, const uint8_t *, size_t, bool);
typedef void (*spaces_pairing_client_transcript_handler_t)(void *, const uint8_t *, size_t, bool);
typedef void (*spaces_pairing_client_approval_handler_t)(void *, bool);
typedef void (*spaces_pairing_client_close_handler_t)(void *);
typedef void (*spaces_pairing_client_release_handler_t)(void *);
// The client consumes context ownership and calls release exactly once, including start failure.
void *spaces_pairing_client_start(spaces_pairing_client_qr_handler_t qr,
    spaces_pairing_client_transcript_handler_t transcript,
    spaces_pairing_client_approval_handler_t approval,
    spaces_pairing_client_close_handler_t close, spaces_pairing_client_release_handler_t release,
    void *context);
// Caller serializes begin against close; callbacks may enqueue another Begin after success.
bool spaces_pairing_client_begin(void *client, uint32_t ttl_ms);
bool spaces_pairing_client_read_transcript(void *client, const char *ceremony_uid);
bool spaces_pairing_client_approve(void *client, const char *ceremony_uid, const uint8_t *digest, size_t length);
// Consumes the caller's handle exactly once, including after the remote-close callback.
// Native callbacks and context release finish asynchronously on the client queue.
void spaces_pairing_client_close(void *client);
int spaces_pairing_client_valid_reply_for_testing(uint32_t variant);
int spaces_pairing_client_valid_transcript_reply_for_testing(uint32_t variant);
int spaces_pairing_client_valid_approval_reply_for_testing(uint32_t variant);
bool spaces_pairing_client_valid_ceremony_uid_for_testing(const char *uid);
bool spaces_pairing_client_lifetime_for_testing(void);
#ifdef __cplusplus
}
#endif
#endif

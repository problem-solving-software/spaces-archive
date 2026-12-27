#ifndef SPACES_PAIRING_SERVICE_H
#define SPACES_PAIRING_SERVICE_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// Callbacks run on a serial native queue and must not wait for authentication or Host IPC.
typedef bool (*spaces_pairing_begin_handler_t)(void *, uint64_t peer, uint64_t request,
                                              const uint8_t digest[32], uint32_t ttl_ms);
typedef bool (*spaces_pairing_read_handler_t)(void *, uint64_t peer, uint64_t request,
                                              const char *ceremony_uid);
typedef bool (*spaces_pairing_approve_handler_t)(void *, uint64_t peer, uint64_t request,
                                                 const char *ceremony_uid, const uint8_t digest[32]);
typedef void (*spaces_pairing_close_handler_t)(void *, uint64_t peer);
typedef void (*spaces_pairing_release_handler_t)(void *);
// Always consumes context ownership, including failure, through release_context exactly once.
void *spaces_pairing_service_start(spaces_pairing_begin_handler_t begin,
    spaces_pairing_read_handler_t read_transcript,
    spaces_pairing_approve_handler_t approve,
    spaces_pairing_close_handler_t close_peer, spaces_pairing_release_handler_t release_context, void *context);
// Copies payload before returning; caller serializes this call against stop(handle).
void spaces_pairing_service_reply(void *handle, uint64_t peer, uint64_t request,
                                  const uint8_t *payload, size_t length);
void spaces_pairing_service_reply_transcript(void *handle, uint64_t peer, uint64_t request,
                                             const uint8_t *payload, size_t length, bool success);
void spaces_pairing_service_reply_approval(void *handle, uint64_t peer, uint64_t request, bool success);
// Consumes the handle once. Invalidates immediately; callback teardown completes asynchronously.
void spaces_pairing_service_stop(void *handle);
bool spaces_pairing_service_lifetime_for_testing(void);
#ifdef __cplusplus
}
#endif
#endif

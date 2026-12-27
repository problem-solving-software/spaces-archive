#ifndef SPACES_BROWSER_HANDOFF_H
#define SPACES_BROWSER_HANDOFF_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif

// Private enrollment transport; neither function authenticates the socket peer.
// Caller must first verify reciprocal code identity and admitted bundle digest.
// Caller retains FD ownership. Every outcome shuts it down; never reuse it.
// Cancellation uses shutdown(fd, SHUT_RDWR), not close/reuse while an exchange runs.
// timeout_ms is 1..10000 for the whole I/O exchange, not per read/write.
typedef bool (*spaces_browser_handoff_admit_t)(
    void *context, uint64_t generation, pid_t helper_parent,
    const uint8_t *url, size_t url_length);

// admit must validate URL, live sealed child/verified helper relationship and
// cancellation, then consume once. It must not block. URL is borrowed only during
// callback. A true callback consumes even if the subsequent acknowledgement fails.
bool spaces_browser_handoff_receive(
    int descriptor, uint64_t generation, uint32_t timeout_ms,
    spaces_browser_handoff_admit_t admit, void *context);

// Sends the original URL and locally computed getppid(), never a caller PID.
// Success means delivery acknowledged, not provider login complete.
bool spaces_browser_handoff_send(
    int descriptor, uint64_t generation, uint32_t timeout_ms,
    const uint8_t *url, size_t url_length);
#ifdef __cplusplus
}
#endif
#endif

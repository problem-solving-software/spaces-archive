#ifndef SPACES_WORKER_BROWSER_LISTENER_H
#define SPACES_WORKER_BROWSER_LISTENER_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

typedef struct spaces_browser_listener spaces_browser_listener_t;
// Creation selects the signed sibling helper and creates a private socket. No caller paths.
spaces_browser_listener_t *spaces_browser_listener_create(uint64_t generation);
const char *spaces_browser_listener_helper(const spaces_browser_listener_t *value);
const char *spaces_browser_listener_socket(const spaces_browser_listener_t *value);
void spaces_browser_listener_retain(spaces_browser_listener_t *value);
void spaces_browser_listener_release(spaces_browser_listener_t *value);
void spaces_browser_listener_cancel(spaces_browser_listener_t *value);

// Must prove that the exact provider child is still owned and matches its sealed image.
// Called on the receive thread; context must remain alive until receive returns.
typedef bool (*spaces_browser_child_check_t)(void *context, pid_t child);
// One receive attempt per listener; callers hold a reference across invocation.
// A failed delivery cannot be retried and never releases provider process custody.
// Output is zeroed on failure. Cancellation may run concurrently, release may not
// destroy the caller's reference until this call returns.
bool spaces_browser_listener_receive(
    spaces_browser_listener_t *value, pid_t child, uint32_t timeout_ms,
    spaces_browser_child_check_t check, void *context,
    uint8_t url[2048], size_t *url_length);
#endif

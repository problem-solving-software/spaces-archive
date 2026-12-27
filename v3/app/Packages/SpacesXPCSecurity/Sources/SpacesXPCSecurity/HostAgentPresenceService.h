#ifndef SPACES_HOST_AGENT_PRESENCE_SERVICE_H
#define SPACES_HOST_AGENT_PRESENCE_SERVICE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef bool (*spaces_presence_prepare_handler_t)(
    void *context,
    const char *session_uid,
    const char *principal_uid,
    const char *client_uid,
    const uint8_t request_sha256[32],
    const uint8_t ui_peer_sha256[32]
);
typedef void (*spaces_presence_disconnect_handler_t)(void *context);

void *spaces_host_agent_presence_service_start(
    spaces_presence_prepare_handler_t prepare,
    spaces_presence_disconnect_handler_t disconnect,
    void *context
);
void spaces_host_agent_presence_service_cancel(void *service);

#endif

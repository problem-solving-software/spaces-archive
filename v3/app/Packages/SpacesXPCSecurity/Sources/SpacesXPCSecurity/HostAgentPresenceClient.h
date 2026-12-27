#ifndef SPACES_HOST_AGENT_PRESENCE_CLIENT_H
#define SPACES_HOST_AGENT_PRESENCE_CLIENT_H

#include <stdbool.h>
#include <stdint.h>

bool spaces_prepare_harness_authentication_presence(
    const char *session_uid,
    const char *principal_uid,
    const char *client_uid,
    const uint8_t request_sha256[32]
);

#endif

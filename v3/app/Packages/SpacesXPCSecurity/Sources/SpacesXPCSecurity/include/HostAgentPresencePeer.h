#ifndef SPACES_HOST_AGENT_PRESENCE_PEER_H
#define SPACES_HOST_AGENT_PRESENCE_PEER_H

#include <stdbool.h>
#include <stdint.h>
#include <xpc/xpc.h>

/* Authenticates the candidate against the original XPC message and derives the
 * existing identity digest. All failures leave digest zeroed. */
bool spaces_copy_presence_peer_digest(
    xpc_object_t message,
    const char *expected_identifier,
    const char *expected_team,
    const uint8_t candidate_cdhash[20],
    uint8_t digest[32]
);

#endif

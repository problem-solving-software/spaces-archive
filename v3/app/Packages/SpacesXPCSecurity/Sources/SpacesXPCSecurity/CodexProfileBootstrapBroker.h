#ifndef CODEX_PROFILE_BOOTSTRAP_BROKER_H
#define CODEX_PROFILE_BOOTSTRAP_BROKER_H

#include "SpacesXPCSecurity.h"
#include <xpc/xpc.h>

bool spaces_codex_profile_bootstrap_handles(const char *operation);
bool spaces_codex_profile_bootstrap_active(void);
void spaces_codex_profile_bootstrap_handle(
    xpc_session_t peer, xpc_object_t message, bool broker_idle
);
int32_t spaces_codex_profile_bootstrap_client_exchange(
    xpc_session_t session, spaces_codex_profile_bootstrap_projection_t *projection
);

/* Authenticated, read-only Claude profile observation uses the same closed two-byte
 * projection and peer/custody idle boundary as Codex bootstrap. */
int32_t spaces_claude_profile_observation_client_exchange(
    xpc_session_t session, spaces_codex_profile_bootstrap_projection_t *projection
);

#if DEBUG
bool spaces_claude_profile_observation_request_valid_for_testing(xpc_object_t request);
bool spaces_claude_profile_observation_admitted_for_testing(
    xpc_object_t request, bool broker_idle
);
bool spaces_claude_profile_observation_parse_reply_for_testing(
    xpc_object_t reply, spaces_codex_profile_bootstrap_projection_t *projection
);
#endif

#endif

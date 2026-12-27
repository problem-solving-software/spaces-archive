#ifndef SPACES_CLAUDE_PROFILE_OBSERVATION_H
#define SPACES_CLAUDE_PROFILE_OBSERVATION_H

#include "SpacesXPCEnrollment.h"

/* Read-only observation of the fixed ClaudeCode/default-v1 provider profile. */
spaces_codex_profile_bootstrap_projection_t
spaces_observe_resolved_claude_code_provider_profile(void);

/* Requests an authenticated Worker observation of the fixed Claude profile. */
int32_t spaces_worker_broker_client_observe_claude_profile(
    spaces_worker_broker_client_t client,
    spaces_codex_profile_bootstrap_projection_t *projection
);

#if DEBUG
spaces_codex_profile_bootstrap_projection_t
spaces_observe_claude_code_provider_profile_at_for_testing(
    const char *user_home, uid_t expected_owner);
bool spaces_claude_profile_observation_request_valid_for_testing(xpc_object_t request);
bool spaces_claude_profile_observation_admitted_for_testing(
    xpc_object_t request, bool broker_idle
);
bool spaces_claude_profile_observation_parse_reply_for_testing(
    xpc_object_t reply, spaces_codex_profile_bootstrap_projection_t *projection
);
#endif

#endif

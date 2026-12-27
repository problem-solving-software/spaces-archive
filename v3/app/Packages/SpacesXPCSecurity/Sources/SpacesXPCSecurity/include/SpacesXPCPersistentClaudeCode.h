#ifndef SPACES_XPC_PERSISTENT_CLAUDE_CODE_H
#define SPACES_XPC_PERSISTENT_CLAUDE_CODE_H

#include "SpacesXPCSecurity.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef spaces_codex_sealed_identity_t spaces_claude_code_sealed_identity_t;

int32_t spaces_worker_broker_client_start_persistent_claude_code(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *body,
    size_t body_length,
    const char *worker_ref,
    const char *host_signing_algorithm,
    const void *host_public_key,
    size_t host_public_key_length,
    const char *provider_state_ref,
    const spaces_claude_code_sealed_identity_t *identity,
    void **reply_body,
    size_t *reply_body_length
);

#if DEBUG
#include <xpc/xpc.h>
bool spaces_worker_reply_is_persistent_claude_code_unavailable_for_testing(
    xpc_object_t reply
);
xpc_object_t
spaces_worker_make_persistent_claude_code_unavailable_reply_for_testing(void);
bool spaces_worker_provider_seal_environment_build_for_testing(
    const char *selector,
    const spaces_codex_sealed_identity_t *identity,
    char *out[6]
);
#endif

#ifdef __cplusplus
}
#endif

#endif

#ifndef SPACES_CODEX_OWNER_CHAIN_POLICY_H
#define SPACES_CODEX_OWNER_CHAIN_POLICY_H

#include "SpacesXPCSecurity.h"

#include <stdbool.h>
#include <sys/stat.h>

typedef struct {
    bool has_bundle;
    bool non_root;
    uid_t owner;
    gid_t group;
} spaces_codex_owner_chain_state_t;

bool spaces_codex_owner_chain_accept_component(
    const struct stat *status, bool applications_exception, bool bundle,
    uid_t host_euid, spaces_codex_owner_chain_state_t *state
);
bool spaces_codex_owner_chain_root_component_is_safe(
    const struct stat *status, bool applications_exception
);
bool spaces_codex_owner_chain_non_root_component_is_safe(
    const struct stat *status, uid_t host_euid, bool applications_exception
);

#if DEBUG
bool spaces_codex_owner_chain_is_safe_for_testing(
    uid_t host_euid, const spaces_codex_owner_chain_component_t *components,
    size_t count
);
#endif

#endif

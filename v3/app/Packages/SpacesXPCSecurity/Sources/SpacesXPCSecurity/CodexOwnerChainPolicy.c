#include "CodexOwnerChainPolicy.h"

#include <string.h>

bool spaces_codex_owner_chain_root_component_is_safe(
    const struct stat *status, bool applications_exception
) {
    if (status == NULL || !S_ISDIR(status->st_mode)) return false;
    if (applications_exception) {
        return status->st_uid == 0 && status->st_gid == 80
            && ((status->st_mode & 07777) == 0755
                || (status->st_mode & 07777) == 0775);
    }
    return status->st_uid == 0 && (status->st_mode & 0022) == 0;
}

bool spaces_codex_owner_chain_non_root_component_is_safe(
    const struct stat *status, uid_t host_euid, bool applications_exception
) {
    if (status == NULL || !S_ISDIR(status->st_mode)) return false;
    if (applications_exception) return spaces_codex_owner_chain_root_component_is_safe(
        status, true
    );
    return host_euid == 502 && host_euid != status->st_uid
        && status->st_uid == 501 && status->st_gid == 80
        && (status->st_mode & 07777) == 0755;
}

bool spaces_codex_owner_chain_accept_component(
    const struct stat *status, bool applications_exception, bool bundle,
    uid_t host_euid, spaces_codex_owner_chain_state_t *state
) {
    if (state == NULL || (!spaces_codex_owner_chain_root_component_is_safe(
            status, applications_exception
        ) && !spaces_codex_owner_chain_non_root_component_is_safe(
            status, host_euid, applications_exception
        ))) return false;
    if (bundle) {
        state->has_bundle = true;
        state->non_root = !spaces_codex_owner_chain_root_component_is_safe(
            status, false
        );
        state->owner = status->st_uid;
        state->group = status->st_gid;
        return true;
    }
    return !state->has_bundle || (
        status->st_uid == state->owner && status->st_gid == state->group
    );
}

#if DEBUG
bool spaces_codex_owner_chain_is_safe_for_testing(
    uid_t host_euid, const spaces_codex_owner_chain_component_t *components,
    size_t count
) {
    if (components == NULL || count == 0) return false;
    spaces_codex_owner_chain_state_t state = {0};
    for (size_t index = 0; index < count; index += 1) {
        struct stat status = {0};
        status.st_mode = S_IFDIR | (components[index].mode & 07777);
        status.st_uid = components[index].owner;
        status.st_gid = components[index].group;
        if (!spaces_codex_owner_chain_accept_component(
                &status, components[index].applications_exception,
                components[index].bundle, host_euid, &state
            )) return false;
    }
    return state.has_bundle;
}

bool spaces_codex_installation_ancestor_policy_for_testing(
    uid_t owner, gid_t group, uint32_t mode, bool applications_exception
) {
    struct stat status = {0};
    status.st_mode = S_IFDIR | (mode & 07777);
    status.st_uid = owner;
    status.st_gid = group;
    return spaces_codex_owner_chain_root_component_is_safe(&status, applications_exception);
}

bool spaces_codex_non_root_ownership_policy_for_testing(
    uid_t host_euid, uid_t owner, gid_t group, uint32_t mode,
    bool applications_exception
) {
    struct stat status = {0};
    status.st_mode = S_IFDIR | (mode & 07777);
    status.st_uid = owner;
    status.st_gid = group;
    return spaces_codex_owner_chain_non_root_component_is_safe(
        &status, host_euid, applications_exception
    );
}
#endif

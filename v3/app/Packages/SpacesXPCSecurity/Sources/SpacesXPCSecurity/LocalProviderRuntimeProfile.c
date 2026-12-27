#include "SpacesLocalProviderRuntimeProfile.h"

#include "ProviderProfile.h"
#include "SpacesLocalProviderProfile.h"

#include <pwd.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Managed descriptors are duplicated here deliberately: this seam must bind a local selector to
 * exactly one managed root, and must not become a second caller able to widen the managed rows. */
static const spaces_provider_profile_descriptor_t codex_managed = {
    "Codex", ".codex", "spaces.provider-state.codex.default.v1"
};
static const spaces_provider_profile_descriptor_t claude_code_managed = {
    "ClaudeCode", ".claude", "spaces.provider-state.claude-code.default.v1"
};

/* The closed local selector set, unchanged from the local resolver's own whitelist. */
static const spaces_provider_profile_descriptor_t *managed_binding(const char *selector) {
    if (!selector) return NULL;
    if (strcmp(selector, "spaces.provider-state.codex.local-user.v1") == 0)
        return &codex_managed;
    if (strcmp(selector, "spaces.provider-state.claude-code.local-user.v1") == 0)
        return &claude_code_managed;
    return NULL;
}

static bool reset_outputs(char **configuration, char **temporary) {
    if (configuration) *configuration = NULL;
    if (temporary) *temporary = NULL;
    return configuration && temporary && configuration != temporary;
}

static spaces_local_provider_runtime_profile_status_t local_status(
    spaces_local_provider_profile_status_t status) {
    switch (status) {
        case SPACES_LOCAL_PROVIDER_PROFILE_READY:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY;
        case SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR;
        case SPACES_LOCAL_PROVIDER_PROFILE_INVALID_ARGUMENT:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT;
        case SPACES_LOCAL_PROVIDER_PROFILE_MISSING:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_MISSING;
        case SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE;
        case SPACES_LOCAL_PROVIDER_PROFILE_PERMISSION_DENIED:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_PERMISSION_DENIED;
        case SPACES_LOCAL_PROVIDER_PROFILE_LOOKUP_FAILED:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_LOOKUP_FAILED;
        case SPACES_LOCAL_PROVIDER_PROFILE_SYSTEM_ERROR:
        default:
            return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_SYSTEM_ERROR;
    }
}

/* The managed side never creates: an absent or unsafe layout stays unavailable. The returned tmp
 * must be exactly <managed profile>/tmp, so no other path can reach the temporary output. */
static spaces_local_provider_runtime_profile_status_t resolve_managed_temporary(
    const spaces_provider_profile_descriptor_t *descriptor, const char *managed_user_home,
    uid_t owner, char **temporary) {
    *temporary = NULL;
    char *managed_home = NULL, *managed_temporary = NULL;
    if (!spaces_resolve_provider_profile(descriptor, managed_user_home, owner, false,
                                         &managed_home, &managed_temporary))
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE;
    char *expected = NULL;
    spaces_local_provider_runtime_profile_status_t status =
        SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_SYSTEM_ERROR;
    if (!managed_home || !managed_temporary || asprintf(&expected, "%s/tmp", managed_home) < 0) {
        expected = NULL; /* asprintf leaves the pointer indeterminate when it fails. */
    } else if (strcmp(expected, managed_temporary) != 0) {
        status = SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE;
    } else {
        *temporary = managed_temporary;
        managed_temporary = NULL;
        status = SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY;
    }
    free(expected);
    free(managed_home);
    free(managed_temporary);
    return status;
}

spaces_local_provider_runtime_profile_status_t spaces_resolve_local_provider_runtime_profile(
    const char *selector, char **configuration, char **temporary) {
    if (!reset_outputs(configuration, temporary))
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT;
    const spaces_provider_profile_descriptor_t *descriptor = managed_binding(selector);
    if (!descriptor) return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR;

    /* The local account is resolved through its own production entry point, which derives the
     * home from the effective uid rather than any inherited HOME or supplied path. */
    char *local_home = NULL, *local_configuration = NULL;
    spaces_local_provider_runtime_profile_status_t status = local_status(
        spaces_resolve_local_provider_profile(selector, &local_home, &local_configuration));
    free(local_home);
    if (status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY || !local_configuration) {
        free(local_configuration);
        return status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY
            ? SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_SYSTEM_ERROR : status;
    }

    uid_t owner = geteuid();
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t size = suggested > 0 && suggested <= 65536 ? (size_t)suggested : 16384;
    char *buffer = malloc(size);
    if (!buffer) {
        free(local_configuration);
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_SYSTEM_ERROR;
    }
    struct passwd record;
    struct passwd *account = NULL;
    char *managed_temporary = NULL;
    status = getpwuid_r(owner, &record, buffer, size, &account) == 0 && account
            && account->pw_uid == owner && account->pw_dir
        ? resolve_managed_temporary(descriptor, account->pw_dir, owner, &managed_temporary)
        : SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_LOOKUP_FAILED;
    free(buffer);
    if (status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY) {
        free(local_configuration);
        free(managed_temporary);
        return status;
    }
    *configuration = local_configuration;
    *temporary = managed_temporary;
    return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY;
}

#if DEBUG
/* Same composition as production, with the two roots injected instead of derived from the
 * account record. Every safety and layout check below is the shared one. */
spaces_local_provider_runtime_profile_status_t
spaces_resolve_local_provider_runtime_profile_at_for_testing(
    const char *selector, const char *local_home, const char *managed_user_home, uid_t owner,
    char **configuration, char **temporary) {
    if (!reset_outputs(configuration, temporary))
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT;
    const spaces_provider_profile_descriptor_t *descriptor = managed_binding(selector);
    if (!descriptor) return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR;
    if (!local_home || !managed_user_home)
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT;

    char *resolved_home = NULL, *local_configuration = NULL;
    spaces_local_provider_runtime_profile_status_t status = local_status(
        spaces_resolve_local_provider_profile_at_for_testing(
            selector, local_home, owner, &resolved_home, &local_configuration));
    free(resolved_home);
    if (status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY || !local_configuration) {
        free(local_configuration);
        return status == SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY
            ? SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_SYSTEM_ERROR : status;
    }

    char *managed_temporary = NULL;
    status = resolve_managed_temporary(descriptor, managed_user_home, owner, &managed_temporary);
    if (status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY) {
        free(local_configuration);
        free(managed_temporary);
        return status;
    }
    *configuration = local_configuration;
    *temporary = managed_temporary;
    return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY;
}
#endif

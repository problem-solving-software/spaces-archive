#include "SpacesLocalProviderAccountDetail.h"

#include <errno.h>
#include <pwd.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Composition over the existing runtime-profile resolver. That resolver keeps its signature,
 * statuses and paths; this file only adds the two account values the local probe environment
 * needs, and only for a resolution the existing resolver already accepted. */

static bool reset_outputs(char **configuration, char **temporary, char **home, char **name) {
    if (configuration) *configuration = NULL;
    if (temporary) *temporary = NULL;
    if (home) *home = NULL;
    if (name) *name = NULL;
    if (!configuration || !temporary || !home || !name) return false;
    /* Aliased outputs would let one assignment clobber another and leak an unfreed string. */
    char **outputs[] = {configuration, temporary, home, name};
    for (size_t outer = 0; outer < 4; outer += 1) {
        for (size_t inner = outer + 1; inner < 4; inner += 1) {
            if (outputs[outer] == outputs[inner]) return false;
        }
    }
    return true;
}

/* The short account name always comes from the effective uid's record, never from a path
 * component, an inherited USER or any caller input. */
static bool copy_effective_account_name(char **name) {
    *name = NULL;
    uid_t owner = geteuid();
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t size = suggested > 0 && suggested <= 1048576 ? (size_t)suggested : 16384;
    for (;;) {
        char *buffer = malloc(size);
        if (!buffer) return false;
        struct passwd record;
        struct passwd *account = NULL;
        int error = getpwuid_r(owner, &record, buffer, size, &account);
        if (error == ERANGE && size < 1048576) {
            free(buffer);
            size = size > 524288 ? 1048576 : size * 2;
            continue;
        }
        char *copied = NULL;
        if (error == 0 && account && account->pw_uid == owner && account->pw_name
            && account->pw_name[0] != '\0') {
            copied = strdup(account->pw_name);
        }
        free(buffer);
        if (!copied) return false;
        *name = copied;
        return true;
    }
}

/* The home reported here is the same directory the accepted resolution observed: the
 * configuration directory is always "<home>/<store>", so the home is its parent. Deriving it this
 * way keeps the two values consistent by construction rather than by a second lookup that could
 * disagree with what was actually validated. */
static bool copy_configuration_parent(const char *configuration, char **home) {
    *home = NULL;
    const char *separator = strrchr(configuration, '/');
    if (!separator || separator == configuration || separator[1] == '\0') return false;
    size_t length = (size_t)(separator - configuration);
    char *copied = malloc(length + 1);
    if (!copied) return false;
    memcpy(copied, configuration, length);
    copied[length] = '\0';
    *home = copied;
    return true;
}

static spaces_local_provider_runtime_profile_status_t finish(
    spaces_local_provider_runtime_profile_status_t status,
    char *resolved_configuration, char *resolved_temporary,
    char **configuration, char **temporary, char **home, char **name) {
    if (status != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY) {
        free(resolved_configuration);
        free(resolved_temporary);
        return status;
    }
    char *resolved_home = NULL;
    char *resolved_name = NULL;
    if (!resolved_configuration || !resolved_temporary
        || !copy_configuration_parent(resolved_configuration, &resolved_home)
        || !copy_effective_account_name(&resolved_name)) {
        free(resolved_configuration);
        free(resolved_temporary);
        free(resolved_home);
        free(resolved_name);
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_LOOKUP_FAILED;
    }
    *configuration = resolved_configuration;
    *temporary = resolved_temporary;
    *home = resolved_home;
    *name = resolved_name;
    return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY;
}

/* The same closed local-user set the underlying resolver accepts. Checking it here keeps the
 * unknown-selector status ahead of any filesystem or account work, exactly as callers of the
 * existing resolver already observe. */
static bool known_local_selector(const char *selector) {
    return selector
        && (strcmp(selector, "spaces.provider-state.codex.local-user.v1") == 0
            || strcmp(selector, "spaces.provider-state.claude-code.local-user.v1") == 0);
}

spaces_local_provider_runtime_profile_status_t spaces_resolve_local_provider_account_detail(
    const char *selector, char **configuration, char **temporary, char **home, char **name) {
    bool outputs_usable = reset_outputs(configuration, temporary, home, name);
    if (!known_local_selector(selector))
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR;
    if (!outputs_usable) return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT;
    char *probe_configuration = NULL;
    char *probe_temporary = NULL;
    spaces_local_provider_runtime_profile_status_t status =
        spaces_resolve_local_provider_runtime_profile(selector, &probe_configuration, &probe_temporary);
    return finish(status, probe_configuration, probe_temporary,
                  configuration, temporary, home, name);
}

#if DEBUG
spaces_local_provider_runtime_profile_status_t
spaces_resolve_local_provider_account_detail_at_for_testing(
    const char *selector, const char *local_home, const char *managed_user_home, uid_t owner,
    char **configuration, char **temporary, char **home, char **name) {
    bool outputs_usable = reset_outputs(configuration, temporary, home, name);
    if (!known_local_selector(selector))
        return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR;
    if (!outputs_usable) return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT;
    char *probe_configuration = NULL;
    char *probe_temporary = NULL;
    spaces_local_provider_runtime_profile_status_t status =
        spaces_resolve_local_provider_runtime_profile_at_for_testing(
            selector, local_home, managed_user_home, owner,
            &probe_configuration, &probe_temporary);
    return finish(status, probe_configuration, probe_temporary,
                  configuration, temporary, home, name);
}
#endif

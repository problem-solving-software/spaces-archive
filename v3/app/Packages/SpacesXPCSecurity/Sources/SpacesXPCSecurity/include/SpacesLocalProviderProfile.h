#ifndef SPACES_LOCAL_PROVIDER_PROFILE_H
#define SPACES_LOCAL_PROVIDER_PROFILE_H

#include <sys/types.h>

typedef enum {
    SPACES_LOCAL_PROVIDER_PROFILE_READY = 0,
    SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR = 1,
    SPACES_LOCAL_PROVIDER_PROFILE_MISSING = 2,
    SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE = 3,
    SPACES_LOCAL_PROVIDER_PROFILE_PERMISSION_DENIED = 4,
    SPACES_LOCAL_PROVIDER_PROFILE_LOOKUP_FAILED = 5,
    SPACES_LOCAL_PROVIDER_PROFILE_SYSTEM_ERROR = 6,
    SPACES_LOCAL_PROVIDER_PROFILE_INVALID_ARGUMENT = 7
} spaces_local_provider_profile_status_t;

/* Read-only resolution of the effective user's existing .codex/.claude directory.
 * Accepts only spaces.provider-state.{codex,claude-code}.local-user.v1.
 * Both output addresses must be non-NULL and distinct. Outputs are set to NULL on
 * failure; on READY the caller owns both allocated strings and must free them.
 * No provider credential contents are inspected. Directory safety is observed at
 * resolution time; this API does not retain descriptors or authorize execution.
 */
spaces_local_provider_profile_status_t spaces_resolve_local_provider_profile(
    const char *selector, char **user_home, char **configuration_directory);

#if DEBUG
spaces_local_provider_profile_status_t spaces_resolve_local_provider_profile_at_for_testing(
    const char *selector, const char *user_home, uid_t expected_owner,
    char **resolved_user_home, char **configuration_directory);
#endif

#endif

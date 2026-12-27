#ifndef SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_H
#define SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_H

#include <sys/types.h>

typedef enum {
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY = 0,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_UNKNOWN_SELECTOR = 1,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_INVALID_ARGUMENT = 2,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_MISSING = 3,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_UNSAFE = 4,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_PERMISSION_DENIED = 5,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_LOCAL_LOOKUP_FAILED = 6,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_MANAGED_UNAVAILABLE = 7,
    SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_SYSTEM_ERROR = 8
} spaces_local_provider_runtime_profile_status_t;

/* Read-only pairing of an existing local provider account directory with the corresponding
 * already-existing Spaces-owned managed temporary directory.
 *
 * Accepts only spaces.provider-state.{codex,claude-code}.local-user.v1. Each selector binds to
 * exactly one managed provider root; a selector never reaches another provider's state.
 *
 * The configuration directory comes from the existing effective-uid local resolver: the local
 * home and its .codex/.claude root are observed, never created, repaired or modified. The
 * temporary directory comes from the existing managed provider resolver with creation disabled,
 * so it is always the Spaces-owned <managed profile>/tmp. There is no caller-supplied path input
 * and no fallback to the user home or a shared temporary directory.
 *
 * Both output addresses must be non-NULL and distinct. On any non-READY status both outputs are
 * NULL; on READY the caller owns both allocated strings and must free them.
 *
 * This resolves paths only. It reads no provider credential contents, retains no descriptors,
 * and confers no execution authority, effect admission or ambient tool availability.
 */
spaces_local_provider_runtime_profile_status_t spaces_resolve_local_provider_runtime_profile(
    const char *selector, char **configuration_directory, char **temporary_directory);

#if DEBUG
/* Injected-root seam: `local_home` stands in for the effective-uid account home and
 * `managed_user_home` for the user home under which the managed profile already exists.
 * Both remain subject to the same safety and layout rules as production resolution.
 */
spaces_local_provider_runtime_profile_status_t
spaces_resolve_local_provider_runtime_profile_at_for_testing(
    const char *selector, const char *local_home, const char *managed_user_home,
    uid_t expected_owner, char **configuration_directory, char **temporary_directory);
#endif

#endif

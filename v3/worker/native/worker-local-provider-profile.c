#include "worker-local-provider-profile.h"
#include "SpacesLocalProviderProfile.h"

#include <stdlib.h>
#include <string.h>

static bool matches_and_releases(
    spaces_local_provider_profile_status_t status, char *resolved_home,
    char *configuration, const char *expected_home) {
    bool valid = expected_home != NULL &&
        status == SPACES_LOCAL_PROVIDER_PROFILE_READY &&
        resolved_home != NULL && strcmp(resolved_home, expected_home) == 0;
    free(resolved_home);
    free(configuration);
    return valid;
}

bool spaces_worker_validate_local_provider_profile(
    const char *selector, const char *expected_home) {
    char *resolved_home = NULL;
    char *configuration = NULL;
    spaces_local_provider_profile_status_t status = spaces_resolve_local_provider_profile(
        selector, &resolved_home, &configuration);
    return matches_and_releases(status, resolved_home, configuration, expected_home);
}

#if DEBUG
bool spaces_worker_validate_local_provider_profile_at_for_testing(
    const char *selector, const char *expected_home, const char *home,
    uid_t owner) {
    char *resolved_home = NULL;
    char *configuration = NULL;
    spaces_local_provider_profile_status_t status =
        spaces_resolve_local_provider_profile_at_for_testing(
            selector, home, owner, &resolved_home, &configuration);
    return matches_and_releases(status, resolved_home, configuration, expected_home);
}
#endif

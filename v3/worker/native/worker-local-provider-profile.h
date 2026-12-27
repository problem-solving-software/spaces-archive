#ifndef SPACES_WORKER_LOCAL_PROVIDER_PROFILE_H
#define SPACES_WORKER_LOCAL_PROVIDER_PROFILE_H

#include <stdbool.h>
#include <sys/types.h>

/* Validates the exact local source and effective-user home returned by the
 * shared SpacesXPCSecurity resolver. Both resolver outputs are always freed. */
bool spaces_worker_validate_local_provider_profile(
    const char *selector, const char *expected_home);

#if DEBUG
/* Test-only root/uid seam; production always uses the effective-uid resolver. */
bool spaces_worker_validate_local_provider_profile_at_for_testing(
    const char *selector, const char *expected_home, const char *test_home,
    uid_t expected_owner);
#endif

#endif

#ifndef SPACES_LOCAL_PROVIDER_ACCOUNT_DETAIL_H
#define SPACES_LOCAL_PROVIDER_ACCOUNT_DETAIL_H

#include <sys/types.h>

#include "SpacesLocalProviderRuntimeProfile.h"

/* The local account-probe environment needs the effective user's home directory and short
 * account name in addition to the configuration and temporary directories the existing runtime
 * profile resolver returns. Rather than change that resolver's signature and every caller, this
 * adds one composition on top of it that also reports the two account values.
 *
 * Selector handling, safety rules, statuses and both returned paths are exactly the existing
 * resolver's; this entry point adds no path of its own and no new acceptance. The home and name
 * come from the effective uid's passwd record — never from an inherited HOME/USER, an RPC field
 * or any caller-supplied path.
 *
 * All four output addresses must be non-NULL and mutually distinct. On any non-READY status all
 * four are NULL; on READY the caller owns all four allocated strings and must free them.
 *
 * This resolves values only. It reads no provider credential contents, creates and repairs
 * nothing, and confers no execution authority or ambient tool availability.
 */
spaces_local_provider_runtime_profile_status_t spaces_resolve_local_provider_account_detail(
    const char *selector, char **configuration_directory, char **temporary_directory,
    char **user_home, char **user_name);

#if DEBUG
/* Injected-root seam matching the runtime profile's own testing entry point. The account name is
 * still read from the effective-uid record; only the two roots are injected. */
spaces_local_provider_runtime_profile_status_t
spaces_resolve_local_provider_account_detail_at_for_testing(
    const char *selector, const char *local_home, const char *managed_user_home,
    uid_t expected_owner, char **configuration_directory, char **temporary_directory,
    char **user_home, char **user_name);
#endif

#endif

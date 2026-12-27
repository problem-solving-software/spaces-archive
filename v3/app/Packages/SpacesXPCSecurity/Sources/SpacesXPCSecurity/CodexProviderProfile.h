#ifndef SPACES_CODEX_PROVIDER_PROFILE_H
#define SPACES_CODEX_PROVIDER_PROFILE_H

#include "SpacesXPCSecurity.h"
#include "ProviderProfile.h"

spaces_codex_profile_state_t spaces_codex_provider_profile_state_impl(
    const char *provider_home, uid_t expected_owner);
spaces_codex_profile_state_t spaces_prepare_codex_provider_profile_layout_impl(
    const char *provider_home, uid_t expected_owner,
    spaces_codex_profile_post_create_hook_t post_create_hook, void *hook_context);
bool spaces_resolve_codex_provider_profile(
    bool create, char **provider_home, char **temporary_directory);
spaces_codex_profile_bootstrap_projection_t spaces_prepare_resolved_codex_provider_profile(void);

#endif

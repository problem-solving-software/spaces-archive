#ifndef SPACES_CLAUDE_CODE_PROVIDER_PROFILE_H
#define SPACES_CLAUDE_CODE_PROVIDER_PROFILE_H
#include "ProviderProfile.h"
typedef spaces_provider_profile_state_t spaces_claude_code_profile_state_t;
spaces_claude_code_profile_state_t spaces_claude_code_provider_profile_state_impl(const char *, uid_t);
spaces_claude_code_profile_state_t spaces_prepare_claude_code_provider_profile_layout_impl(const char *, uid_t);
bool spaces_resolve_claude_code_provider_profile(bool, char **, char **);
int32_t spaces_validate_claude_code_provider_profile_layout(const char *, const char *);
#if DEBUG
spaces_claude_code_profile_state_t spaces_claude_code_provider_profile_state_for_testing(const char *, uid_t);
spaces_claude_code_profile_state_t spaces_prepare_claude_code_provider_profile_layout_for_testing(const char *, uid_t);
bool spaces_resolve_claude_code_provider_profile_at_for_testing(const char *, uid_t, bool, char **, char **);
#endif
#endif

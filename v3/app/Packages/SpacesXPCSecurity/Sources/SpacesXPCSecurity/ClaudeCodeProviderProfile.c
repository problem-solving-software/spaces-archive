#include "ClaudeCodeProviderProfile.h"
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sysexits.h>
#include <string.h>

static const spaces_provider_profile_descriptor_t descriptor = {
    "ClaudeCode", ".claude", "spaces.provider-state.claude-code.default.v1"
};

spaces_claude_code_profile_state_t spaces_claude_code_provider_profile_state_impl(const char *home, uid_t owner) {
    return spaces_provider_profile_state(&descriptor, home, owner);
}
spaces_claude_code_profile_state_t spaces_claude_code_provider_profile_state(const char *home, uid_t owner) {
    return spaces_claude_code_provider_profile_state_impl(home, owner);
}
spaces_claude_code_profile_state_t spaces_prepare_claude_code_provider_profile_layout_impl(const char *home, uid_t owner) {
    return spaces_prepare_provider_profile_layout(&descriptor, home, owner, NULL, NULL);
}
spaces_claude_code_profile_state_t spaces_prepare_claude_code_provider_profile_layout(const char *home) {
    return spaces_prepare_claude_code_provider_profile_layout_impl(home, geteuid());
}
static bool resolve_at(const char *user_home, uid_t owner, bool create, char **home, char **tmp) {
    return spaces_resolve_provider_profile(&descriptor, user_home, owner, create, home, tmp);
}
bool spaces_resolve_claude_code_provider_profile(bool create, char **home, char **tmp) {
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX); size_t size = suggested > 0 && suggested <= 65536 ? (size_t)suggested : 16384;
    char *buffer = malloc(size); if (!buffer) return false; struct passwd record; struct passwd *result = NULL;
    bool ok = getpwuid_r(geteuid(), &record, buffer, size, &result) == 0 && result && result->pw_dir && resolve_at(result->pw_dir, geteuid(), create, home, tmp);
    free(buffer); return ok;
}
int32_t spaces_validate_claude_code_provider_profile_layout(const char *home, const char *tmp) {
    if (!home || !tmp) return EX_USAGE;
    char *expected = NULL;
    if (asprintf(&expected, "%s/tmp", home) < 0 || strcmp(expected, tmp) != 0) { free(expected); return EX_CONFIG; }
    free(expected);
    return spaces_claude_code_provider_profile_state_impl(home, geteuid()) == SPACES_PROVIDER_PROFILE_READY ? EX_OK : EX_CONFIG;
}
#if DEBUG
spaces_claude_code_profile_state_t spaces_claude_code_provider_profile_state_for_testing(const char *home, uid_t owner) { return spaces_claude_code_provider_profile_state_impl(home, owner); }
spaces_claude_code_profile_state_t spaces_prepare_claude_code_provider_profile_layout_for_testing(const char *home, uid_t owner) { return spaces_prepare_claude_code_provider_profile_layout_impl(home, owner); }
bool spaces_resolve_claude_code_provider_profile_at_for_testing(const char *user_home, uid_t owner, bool create, char **home, char **tmp) { return resolve_at(user_home, owner, create, home, tmp); }
#endif

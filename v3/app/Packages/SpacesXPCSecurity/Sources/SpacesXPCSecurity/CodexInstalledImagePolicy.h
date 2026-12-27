#ifndef SPACES_CODEX_INSTALLED_IMAGE_POLICY_H
#define SPACES_CODEX_INSTALLED_IMAGE_POLICY_H

#include "SpacesXPCSecurity.h"

/* Internal filesystem helpers shared by the profile and installed-image gates. */
bool spaces_installed_path_has_no_symlink_components(const char *path);
bool spaces_installed_fd_has_no_extended_acl(int descriptor);
bool spaces_installed_path_has_no_extended_acl(const char *path);

/* The one production installed-image predicate. */
bool spaces_codex_installed_image_validate(spaces_codex_executable_report_t *report);

#if DEBUG
bool spaces_codex_installed_image_validate_for_testing(
    spaces_codex_executable_report_t *report
);
bool spaces_codex_fixed_namespace_is_safe_for_testing(void);
#endif

#endif

#ifndef SPACES_CLAUDE_INSTALLED_IMAGE_POLICY_H
#define SPACES_CLAUDE_INSTALLED_IMAGE_POLICY_H

#include "CodexInstalledImagePolicy.h"
#include <Security/Security.h>

bool spaces_claude_code_installed_image_validate(
    spaces_codex_executable_report_t *report
);
SecRequirementRef spaces_claude_code_copy_requirement(void);
bool spaces_claude_code_signing_hashes_match(
    CFDictionaryRef information, const uint8_t expected_cdhash[20]
);

#endif

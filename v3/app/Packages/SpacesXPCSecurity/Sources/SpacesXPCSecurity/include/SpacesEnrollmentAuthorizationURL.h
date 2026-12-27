#ifndef SPACES_ENROLLMENT_AUTHORIZATION_URL_H
#define SPACES_ENROLLMENT_AUTHORIZATION_URL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool spaces_codex_authorization_url_valid(const uint8_t *value, size_t length);
bool spaces_claude_browser_authorization_url_valid(const uint8_t *value, size_t length);

#endif

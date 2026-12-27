#ifndef SPACES_CODEX_ENROLLMENT_RESPONSES_H
#define SPACES_CODEX_ENROLLMENT_RESPONSES_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
bool spaces_codex_build_cancel_response(uint64_t, const char *, void **, size_t *);
bool spaces_codex_build_cancel_terminal(uint64_t, const char *, void **, size_t *);
#endif

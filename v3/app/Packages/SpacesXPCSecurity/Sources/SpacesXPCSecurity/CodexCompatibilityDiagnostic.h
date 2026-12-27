#ifndef SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_H
#define SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_H

#include <fcntl.h>
#include <stdbool.h>

#define SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE \
    "spaces.worker.codex-compatibility-diagnostic.v1"
#define SPACES_CODEX_DIAGNOSTIC_ARTIFACT_FLAGS \
    (O_RDWR | O_APPEND | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC)

bool spaces_codex_diagnostic_validate_artifact_fd(int descriptor);
int spaces_codex_diagnostic_open_fixed_file(
    int directory_descriptor, const char *name, int flags, mode_t mode);

#endif

#include "CodexCompatibilityDiagnostic.h"

#include <errno.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static bool fixed_name(const char *name) {
    return name != NULL && (strcmp(name, "observations.spcd") == 0
        || strcmp(name, "receipt.json") == 0
        || strcmp(name, "classification.json") == 0
        || strcmp(name, "terminal.jsonl") == 0);
}

bool spaces_codex_diagnostic_validate_artifact_fd(int descriptor) {
    if (descriptor < 0) return false;
    struct stat facts;
    if (fstat(descriptor, &facts) != 0 || !S_ISREG(facts.st_mode)
        || facts.st_uid != geteuid() || facts.st_nlink != 1
        || (facts.st_mode & 07777) != 0600) return false;
    int descriptor_flags = fcntl(descriptor, F_GETFD);
    return descriptor_flags >= 0 && (descriptor_flags & FD_CLOEXEC) != 0;
}

int spaces_codex_diagnostic_open_fixed_file(
    int directory_descriptor, const char *name, int flags, mode_t mode
) {
    if (directory_descriptor < 0 || !fixed_name(name) || mode != 0600) {
        errno = EINVAL;
        return -1;
    }
    const int required = O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC;
    if ((flags & required) != required) {
        errno = EINVAL;
        return -1;
    }
    int descriptor = openat(directory_descriptor, name, flags, mode);
    if (descriptor < 0) return -1;
    if (!spaces_codex_diagnostic_validate_artifact_fd(descriptor)) {
        (void)close(descriptor);
        errno = EPERM;
        return -1;
    }
    return descriptor;
}

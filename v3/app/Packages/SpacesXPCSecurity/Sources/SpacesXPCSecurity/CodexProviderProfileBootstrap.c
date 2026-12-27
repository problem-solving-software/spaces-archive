#include "CodexProviderProfile.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const spaces_provider_profile_descriptor_t codex_descriptor = {
    "Codex", ".codex", "spaces.provider-state.codex.default.v1"
};

static bool empty_directory(int fd) {
    int copy = dup(fd); if (copy < 0) return false;
    DIR *directory = fdopendir(copy); if (!directory) { close(copy); return false; }
    bool empty = true; struct dirent *entry; errno = 0;
    while ((entry = readdir(directory))) {
        if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) { empty = false; break; }
    }
    int error = errno; closedir(directory); return empty && error == 0;
}

static bool only_expected_children(int fd) {
    int copy = dup(fd); if (copy < 0) return false;
    DIR *directory = fdopendir(copy); if (!directory) { close(copy); return false; }
    bool valid = true; struct dirent *entry; errno = 0;
    while ((entry = readdir(directory))) {
        const char *name = entry->d_name;
        if (strcmp(name, ".") && strcmp(name, "..") && strcmp(name, ".codex") && strcmp(name, "tmp")) {
            valid = false; break;
        }
    }
    int error = errno; closedir(directory); return valid && error == 0;
}

static bool safe_directory(int parent, const char *name, uid_t owner, int *out,
                           spaces_codex_profile_reason_t *reason) {
    struct stat observed, opened;
    if (fstatat(parent, name, &observed, AT_SYMLINK_NOFOLLOW) != 0) return false;
    if (S_ISLNK(observed.st_mode)) { if (reason) *reason = SPACES_CODEX_PROFILE_REASON_SYMLINK; return false; }
    if (!S_ISDIR(observed.st_mode)) { if (reason) *reason = SPACES_CODEX_PROFILE_REASON_ANCESTOR; return false; }
    if (observed.st_uid != owner) { if (reason) *reason = SPACES_CODEX_PROFILE_REASON_OWNER; return false; }
    if ((observed.st_mode & 0777) != 0700) { if (reason) *reason = SPACES_CODEX_PROFILE_REASON_MODE; return false; }
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0 || fstat(fd, &opened) != 0 || opened.st_dev != observed.st_dev
        || opened.st_ino != observed.st_ino || opened.st_uid != owner
        || (opened.st_mode & 0777) != 0700) { if (fd >= 0) close(fd); if (reason) *reason = SPACES_CODEX_PROFILE_REASON_ANCESTOR; return false; }
    *out = fd; return true;
}

static bool open_parent(const char *path, char **leaf, int *out) {
    if (!path || path[0] != '/' || path[1] == '\0' || path[strlen(path) - 1] == '/' || strstr(path, "//")) return false;
    char *copy = strdup(path + 1); if (!copy) return false;
    int directory = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    char *cursor = NULL; char *component = directory < 0 ? NULL : strtok_r(copy, "/", &cursor);
    bool valid = directory >= 0;
    while (valid && component) {
        char *next = strtok_r(NULL, "/", &cursor);
        if (!strcmp(component, ".") || !strcmp(component, "..")) { valid = false; break; }
        if (!next) { *leaf = strdup(component); valid = *leaf != NULL; break; }
        struct stat observed, opened;
        int child = fstatat(directory, component, &observed, AT_SYMLINK_NOFOLLOW) == 0 && S_ISDIR(observed.st_mode)
            ? openat(directory, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW) : -1;
        if (child < 0 || fstat(child, &opened) != 0 || opened.st_dev != observed.st_dev || opened.st_ino != observed.st_ino) {
            if (child >= 0) close(child); valid = false; break;
        }
        close(directory); directory = child; component = next;
    }
    free(copy);
    if (!valid || !*leaf) { if (directory >= 0) close(directory); free(*leaf); *leaf = NULL; return false; }
    *out = directory; return true;
}

static spaces_codex_profile_bootstrap_projection_t inspect(const char *home, uid_t owner) {
    spaces_codex_profile_bootstrap_projection_t result = {
        SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE, SPACES_CODEX_PROFILE_REASON_ANCESTOR};
    char *leaf = NULL; int parent = -1;
    if (!open_parent(home, &leaf, &parent)) { free(leaf); return result; }
    struct stat status;
    if (fstatat(parent, leaf, &status, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno == ENOENT) result = (spaces_codex_profile_bootstrap_projection_t){
            SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT, SPACES_CODEX_PROFILE_REASON_NONE};
        close(parent); free(leaf); return result;
    }
    int profile = -1;
    if (safe_directory(parent, leaf, owner, &profile, &result.reason)) {
        bool missing = false; bool unsafe = !only_expected_children(profile); int child[2] = {-1, -1};
        if (unsafe) result.reason = SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL;
        const char *names[] = { ".codex", "tmp" };
        for (size_t index = 0; index < 2 && !unsafe; ++index) {
            if (fstatat(profile, names[index], &status, AT_SYMLINK_NOFOLLOW) != 0) {
                if (errno == ENOENT) { missing = true; continue; }
                unsafe = true; break;
            }
            if (!safe_directory(profile, names[index], owner, &child[index], &result.reason)) unsafe = true;
        }
        if (!unsafe && missing) for (size_t index = 0; index < 2; ++index)
            if (child[index] >= 0 && !empty_directory(child[index])) {
                unsafe = true; result.reason = SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL;
            }
        for (size_t index = 0; index < 2; ++index) if (child[index] >= 0) close(child[index]);
        if (!unsafe) result = (spaces_codex_profile_bootstrap_projection_t){
            missing ? SPACES_CODEX_PROFILE_BOOTSTRAP_PARTIAL : SPACES_CODEX_PROFILE_BOOTSTRAP_READY,
            SPACES_CODEX_PROFILE_REASON_NONE};
        close(profile);
    }
    close(parent); free(leaf); return result;
}

static spaces_codex_profile_bootstrap_projection_t prepare_user_home(const char *user_home, uid_t owner) {
    spaces_codex_profile_bootstrap_projection_t result = {
        SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE};
    char *home = NULL;
    if (asprintf(&home, "%s/Library/Application Support/Spaces/ProviderState/Codex/default-v1", user_home) < 0) return result;
    result = inspect(home, owner);
    if (result.state == SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT ||
        (result.state == SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE && result.reason == SPACES_CODEX_PROFILE_REASON_ANCESTOR)) {
        if (spaces_prepare_provider_profile_ancestors(&codex_descriptor, user_home, owner)) {
            result = inspect(home, owner);
            if (result.state == SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT) {
                (void)spaces_prepare_codex_provider_profile_layout_impl(home, owner, NULL, NULL);
                result = inspect(home, owner);
            }
        }
    }
    free(home); return result;
}

spaces_codex_profile_bootstrap_projection_t spaces_prepare_resolved_codex_provider_profile(void) {
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t length = suggested > 0 && suggested <= 65536 ? (size_t)suggested : 16384;
    spaces_codex_profile_bootstrap_projection_t unknown = {
        SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE};
    char *buffer = malloc(length); if (!buffer) return unknown;
    struct passwd record; struct passwd *result = NULL;
    if (getpwuid_r(geteuid(), &record, buffer, length, &result) == 0 && result && result->pw_dir)
        unknown = prepare_user_home(result->pw_dir, geteuid());
    free(buffer); return unknown;
}

#if DEBUG
spaces_codex_profile_bootstrap_projection_t spaces_prepare_resolved_codex_profile_at_for_testing(
    const char *user_home, uid_t owner) { return prepare_user_home(user_home, owner); }
spaces_codex_profile_bootstrap_projection_t spaces_prepare_codex_profile_bootstrap_at_for_testing(
    const char *home, uid_t owner) {
    spaces_codex_profile_bootstrap_projection_t result = inspect(home, owner);
    if (result.state == SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT) {
        (void)spaces_prepare_codex_provider_profile_layout_impl(home, owner, NULL, NULL);
        result = inspect(home, owner);
    }
    return result;
}
#endif

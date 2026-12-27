#include "ClaudeProviderProfileObservation.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *store_name = ".claude";

static spaces_codex_profile_bootstrap_projection_t projection(
    spaces_codex_profile_bootstrap_state_t state,
    spaces_codex_profile_reason_t reason) {
    spaces_codex_profile_bootstrap_projection_t result = { state, reason };
    return result;
}

static int directory_empty(int fd) {
    int copy = dup(fd);
    if (copy < 0) return -1;
    DIR *directory = fdopendir(copy);
    if (!directory) { close(copy); return -1; }
    bool empty = true;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(directory))) {
        if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) {
            empty = false;
            break;
        }
    }
    int saved = errno;
    closedir(directory);
    return saved != 0 ? -1 : empty ? 1 : 0;
}

static int expected_children(int fd) {
    int copy = dup(fd);
    if (copy < 0) return -1;
    DIR *directory = fdopendir(copy);
    if (!directory) { close(copy); return -1; }
    bool valid = true;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(directory))) {
        const char *name = entry->d_name;
        if (strcmp(name, ".") && strcmp(name, "..") &&
            strcmp(name, store_name) && strcmp(name, "tmp")) {
            valid = false;
            break;
        }
    }
    int saved = errno;
    closedir(directory);
    return saved != 0 ? -1 : valid ? 1 : 0;
}

/* Opens an existing directory without following any component symlink. */
static int open_existing(int parent, const char *name, uid_t owner,
                         bool private_mode, spaces_codex_profile_reason_t *reason) {
    struct stat observed, opened;
    if (fstatat(parent, name, &observed, AT_SYMLINK_NOFOLLOW) != 0) return -1;
    if (S_ISLNK(observed.st_mode)) { *reason = SPACES_CODEX_PROFILE_REASON_SYMLINK; return -2; }
    if (!S_ISDIR(observed.st_mode)) { *reason = SPACES_CODEX_PROFILE_REASON_ANCESTOR; return -2; }
    if (observed.st_uid != owner) { *reason = SPACES_CODEX_PROFILE_REASON_OWNER; return -2; }
    if (private_mode ? ((observed.st_mode & 07777) != 0700) : ((observed.st_mode & 0022) != 0)) {
        *reason = SPACES_CODEX_PROFILE_REASON_MODE;
        return -2;
    }
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0 || fstat(fd, &opened) != 0 || opened.st_dev != observed.st_dev ||
        opened.st_ino != observed.st_ino || opened.st_uid != owner ||
        !S_ISDIR(opened.st_mode) ||
        (private_mode ? ((opened.st_mode & 07777) != 0700) : ((opened.st_mode & 0022) != 0))) {
        if (fd >= 0) close(fd);
        *reason = SPACES_CODEX_PROFILE_REASON_ANCESTOR;
        return -2;
    }
    return fd;
}

static int open_root(void) {
    return open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
}

static int open_user_home(const char *path, uid_t owner,
                          spaces_codex_profile_reason_t *reason) {
    int current = open_root();
    if (current < 0) return -1;
    char *copy = strdup(path + 1);
    if (!copy) { close(current); errno = ENOMEM; return -1; }
    char *cursor = NULL;
    char *component = strtok_r(copy, "/", &cursor);
    while (component) {
        if (!strcmp(component, ".") || !strcmp(component, "..")) {
            free(copy); close(current); *reason = SPACES_CODEX_PROFILE_REASON_ANCESTOR;
            return -2;
        }
        char *next_component = strtok_r(NULL, "/", &cursor);
        int next;
        if (next_component) {
            struct stat observed, opened;
            if (fstatat(current, component, &observed, AT_SYMLINK_NOFOLLOW) != 0) {
                free(copy); close(current); return -1;
            }
            if (S_ISLNK(observed.st_mode) || !S_ISDIR(observed.st_mode)) {
                free(copy); close(current); *reason = S_ISLNK(observed.st_mode)
                    ? SPACES_CODEX_PROFILE_REASON_SYMLINK : SPACES_CODEX_PROFILE_REASON_ANCESTOR;
                return -2;
            }
            next = openat(current, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
            if (next < 0 || fstat(next, &opened) != 0 || opened.st_dev != observed.st_dev ||
                opened.st_ino != observed.st_ino) {
                if (next >= 0) close(next);
                free(copy); close(current); return -1;
            }
        } else {
            next = open_existing(current, component, owner, false, reason);
        }
        if (next < 0) {
            free(copy); close(current);
            return next;
        }
        close(current); current = next; component = next_component;
    }
    free(copy);
    return current;
}

static spaces_codex_profile_bootstrap_projection_t inspect(const char *user_home, uid_t owner) {
    if (!user_home || user_home[0] != '/' || user_home[1] == '\0' ||
        user_home[strlen(user_home) - 1] == '/' || strstr(user_home, "//") ||
        strstr(user_home, "/./") || strstr(user_home, "/../"))
        return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE);

    spaces_codex_profile_reason_t reason = SPACES_CODEX_PROFILE_REASON_NONE;
    int current = open_user_home(user_home, owner, &reason);
    if (current == -2) return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE, reason);
    if (current < 0) return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE);
    /* The selected home itself is an existing user-owned directory. */
    const char *shared[] = { "Library", "Application Support" };
    int next;
    for (size_t i = 0; i < 2; ++i) {
        next = open_existing(current, shared[i], owner, false, &reason);
        if (next == -1) {
            close(current);
            /* Library/Application Support is an existing canonical anchor. Without it,
             * the observer cannot prove that the selected user home is inspectable. */
            return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE);
        }
        if (next < 0) { close(current); return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE, reason); }
        close(current); current = next;
    }
    const char *private_ancestors[] = { "Spaces", "ProviderState", "ClaudeCode" };
    for (size_t i = 0; i < 3; ++i) {
        next = open_existing(current, private_ancestors[i], owner, true, &reason);
        if (next == -1) {
            bool missing = errno == ENOENT;
            close(current);
            return projection(missing ? SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT : SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN,
                               SPACES_CODEX_PROFILE_REASON_NONE);
        }
        if (next < 0) { close(current); return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE, reason); }
        close(current); current = next;
    }

    next = open_existing(current, "default-v1", owner, true, &reason);
    if (next == -1) {
        bool missing = errno == ENOENT;
        close(current);
        return projection(missing ? SPACES_CODEX_PROFILE_BOOTSTRAP_ABSENT : SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN,
                           SPACES_CODEX_PROFILE_REASON_NONE);
    }
    close(current);
    if (next < 0) return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE, reason);
    int profile = next;
    int expected = expected_children(profile);
    if (expected <= 0) {
        close(profile);
        return projection(expected < 0 ? SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN : SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE,
            expected < 0 ? SPACES_CODEX_PROFILE_REASON_NONE : SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL);
    }

    bool missing = false;
    int children[2] = { -1, -1 };
    const char *names[] = { store_name, "tmp" };
    for (size_t i = 0; i < 2; ++i) {
        children[i] = open_existing(profile, names[i], owner, true, &reason);
        if (children[i] == -1) {
            if (errno == ENOENT) { missing = true; continue; }
            for (size_t j = 0; j < 2; ++j) if (children[j] >= 0) close(children[j]);
            close(profile);
            return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE);
        }
        if (children[i] < 0) {
            for (size_t j = 0; j < 2; ++j) if (children[j] >= 0) close(children[j]);
            close(profile); return projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE, reason);
        }
    }
    if (missing) for (size_t i = 0; i < 2; ++i) if (children[i] >= 0) {
        int empty = directory_empty(children[i]);
        if (empty > 0) continue;
        for (size_t j = 0; j < 2; ++j) if (children[j] >= 0) close(children[j]);
        close(profile);
        return projection(empty < 0 ? SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN : SPACES_CODEX_PROFILE_BOOTSTRAP_UNSAFE,
            empty < 0 ? SPACES_CODEX_PROFILE_REASON_NONE : SPACES_CODEX_PROFILE_REASON_NONEMPTY_PARTIAL);
    }
    for (size_t i = 0; i < 2; ++i) if (children[i] >= 0) close(children[i]);
    close(profile);
    return projection(missing ? SPACES_CODEX_PROFILE_BOOTSTRAP_PARTIAL : SPACES_CODEX_PROFILE_BOOTSTRAP_READY,
                      SPACES_CODEX_PROFILE_REASON_NONE);
}

static spaces_codex_profile_bootstrap_projection_t observe_at(const char *user_home, uid_t owner) {
    return inspect(user_home, owner);
}

spaces_codex_profile_bootstrap_projection_t spaces_observe_resolved_claude_code_provider_profile(void) {
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t size = suggested > 0 && suggested <= 65536 ? (size_t)suggested : 16384;
    char *buffer = malloc(size);
    spaces_codex_profile_bootstrap_projection_t unknown = projection(SPACES_CODEX_PROFILE_BOOTSTRAP_UNKNOWN, SPACES_CODEX_PROFILE_REASON_NONE);
    if (!buffer) return unknown;
    struct passwd record; struct passwd *result = NULL;
    if (getpwuid_r(geteuid(), &record, buffer, size, &result) == 0 && result && result->pw_dir)
        unknown = observe_at(result->pw_dir, geteuid());
    free(buffer);
    return unknown;
}

#if DEBUG
spaces_codex_profile_bootstrap_projection_t spaces_observe_claude_code_provider_profile_at_for_testing(
    const char *user_home, uid_t expected_owner) { return observe_at(user_home, expected_owner); }
#endif

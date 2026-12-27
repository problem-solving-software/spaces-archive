#include "ProviderProfile.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static bool spaces_open_profile_parent(const char *path, char **leaf_out, int *parent_out) {
    if (!path || !leaf_out || !parent_out || path[0] != '/' || path[1] == '\0'
        || path[strlen(path) - 1] == '/' || strstr(path, "//")) return false;
    char *copy = strdup(path + 1); if (!copy) return false;
    int directory = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    char *cursor = NULL; char *component = directory < 0 ? NULL : strtok_r(copy, "/", &cursor);
    bool valid = directory >= 0;
    while (valid && component) {
        char *next = strtok_r(NULL, "/", &cursor);
        if (component[0] == '\0' || strcmp(component, ".") == 0 || strcmp(component, "..") == 0) {
            valid = false; break;
        }
        if (!next) { *leaf_out = strdup(component); valid = *leaf_out != NULL; break; }
        struct stat observed, opened;
        int child = fstatat(directory, component, &observed, AT_SYMLINK_NOFOLLOW) == 0
            && S_ISDIR(observed.st_mode) && !S_ISLNK(observed.st_mode)
            ? openat(directory, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW) : -1;
        if (child < 0 || fstat(child, &opened) != 0 || opened.st_dev != observed.st_dev
            || opened.st_ino != observed.st_ino) {
            if (child >= 0) close(child); valid = false; break;
        }
        close(directory); directory = child; component = next;
    }
    free(copy);
    if (!valid || !*leaf_out) { if (directory >= 0) close(directory); free(*leaf_out); *leaf_out = NULL; return false; }
    *parent_out = directory; return true;
}

static bool spaces_safe_directory_at(int parent, const char *name, uid_t owner, int *out) {
    struct stat observed, opened;
    if (fstatat(parent, name, &observed, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISDIR(observed.st_mode)
        || S_ISLNK(observed.st_mode) || observed.st_uid != owner || (observed.st_mode & 0777) != 0700) return false;
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0 || fstat(fd, &opened) != 0 || !S_ISDIR(opened.st_mode) || opened.st_uid != owner
        || (opened.st_mode & 0777) != 0700 || opened.st_dev != observed.st_dev || opened.st_ino != observed.st_ino) {
        if (fd >= 0) close(fd); return false;
    }
    *out = fd; return true;
}

static bool spaces_existing_directory_at(int parent, const char *name, uid_t owner,
                                         bool private_mode, int *out) {
    struct stat observed, opened;
    if (fstatat(parent, name, &observed, AT_SYMLINK_NOFOLLOW) != 0
        || !S_ISDIR(observed.st_mode) || S_ISLNK(observed.st_mode)
        || observed.st_uid != owner || (private_mode ? (observed.st_mode & 07777) != 0700 : (observed.st_mode & 0022) != 0)) return false;
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0 || fstat(fd, &opened) != 0 || !S_ISDIR(opened.st_mode)
        || opened.st_uid != owner || (private_mode ? (opened.st_mode & 07777) != 0700 : (opened.st_mode & 0022) != 0)
        || opened.st_dev != observed.st_dev || opened.st_ino != observed.st_ino) {
        if (fd >= 0) close(fd); return false;
    }
    *out = fd; return true;
}

static bool spaces_create_or_open_private_directory(int parent, const char *name, uid_t owner, int *out) {
    struct stat status;
    if (fstatat(parent, name, &status, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno != ENOENT || mkdirat(parent, name, 0700) != 0) return false;
    }
    return spaces_existing_directory_at(parent, name, owner, true, out);
}

bool spaces_prepare_provider_profile_ancestors(
    const spaces_provider_profile_descriptor_t *descriptor, const char *user_home, uid_t owner) {
    if (!descriptor || !descriptor->root_name || !user_home || user_home[0] != '/'
        || user_home[1] == '\0' || user_home[strlen(user_home) - 1] == '/'
        || strstr(user_home, "//") || strstr(user_home, "/./") || strstr(user_home, "/../")
        || (strcmp(descriptor->root_name, "Codex") != 0 && strcmp(descriptor->root_name, "ClaudeCode") != 0)) return false;
    // Reuse the component walker: O_NOFOLLOW on the final home alone misses interior links.
    char *anchor = NULL, *leaf = NULL; int home = -1;
    if (asprintf(&anchor, "%s/.spaces-profile-anchor", user_home) < 0) return false;
    bool home_opened = spaces_open_profile_parent(anchor, &leaf, &home);
    free(anchor); free(leaf);
    if (!home_opened) return false;
    struct stat home_status;
    if (fstat(home, &home_status) != 0 || !S_ISDIR(home_status.st_mode) || home_status.st_uid != owner || (home_status.st_mode & 0022) != 0) {
        close(home); return false;
    }
    int library = -1, support = -1, spaces = -1, state = -1, root = -1;
    bool ok = spaces_existing_directory_at(home, "Library", owner, false, &library)
        && spaces_existing_directory_at(library, "Application Support", owner, false, &support)
        && spaces_create_or_open_private_directory(support, "Spaces", owner, &spaces)
        && spaces_create_or_open_private_directory(spaces, "ProviderState", owner, &state)
        && spaces_create_or_open_private_directory(state, descriptor->root_name, owner, &root);
    if (ok) {
        char *path = NULL, *profile_leaf = NULL; int named_root = -1;
        struct stat retained, named;
        ok = asprintf(&path, "%s/Library/Application Support/Spaces/ProviderState/%s/default-v1",
                      user_home, descriptor->root_name) >= 0
            && spaces_open_profile_parent(path, &profile_leaf, &named_root)
            && fstat(root, &retained) == 0 && fstat(named_root, &named) == 0
            && retained.st_dev == named.st_dev && retained.st_ino == named.st_ino;
        free(path); free(profile_leaf); if (named_root >= 0) close(named_root);
    }
    if (root >= 0) close(root); if (state >= 0) close(state); if (spaces >= 0) close(spaces);
    if (support >= 0) close(support); if (library >= 0) close(library); close(home);
    return ok;
}

static bool spaces_directory_empty(int fd) {
    int copy = dup(fd); if (copy < 0) return false;
    DIR *directory = fdopendir(copy); if (!directory) { close(copy); return false; }
    bool empty = true; struct dirent *entry; errno = 0;
    while ((entry = readdir(directory))) if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) { empty = false; break; }
    int saved_error = errno; closedir(directory); return empty && saved_error == 0;
}

static bool spaces_profile_has_only_children(int fd, const char *store_name) {
    int copy = dup(fd); if (copy < 0) return false;
    DIR *directory = fdopendir(copy); if (!directory) { close(copy); return false; }
    bool valid = true; struct dirent *entry; errno = 0;
    while ((entry = readdir(directory))) {
        const char *name = entry->d_name;
        if (strcmp(name, ".") && strcmp(name, "..") && strcmp(name, store_name) && strcmp(name, "tmp")) { valid = false; break; }
    }
    int saved_error = errno; closedir(directory); return valid && saved_error == 0;
}

spaces_provider_profile_state_t spaces_provider_profile_state(
    const spaces_provider_profile_descriptor_t *descriptor, const char *home, uid_t owner) {
    if (!descriptor || !descriptor->store_name || !home || home[0] != '/' || home[1] == '\0'
        || home[strlen(home) - 1] == '/' || strstr(home, "//")) return SPACES_PROVIDER_PROFILE_UNSAFE;
    char *leaf = NULL; int parent = -1;
    if (!spaces_open_profile_parent(home, &leaf, &parent)) return SPACES_PROVIDER_PROFILE_UNSAFE;
    struct stat status;
    if (fstatat(parent, leaf, &status, AT_SYMLINK_NOFOLLOW) != 0) { int saved_error = errno; close(parent); free(leaf); return saved_error == ENOENT ? SPACES_PROVIDER_PROFILE_ABSENT : SPACES_PROVIDER_PROFILE_UNSAFE; }
    int profile = -1; bool safe = spaces_safe_directory_at(parent, leaf, owner, &profile); close(parent); free(leaf);
    if (!safe || !spaces_profile_has_only_children(profile, descriptor->store_name)) { if (profile >= 0) close(profile); return SPACES_PROVIDER_PROFILE_UNSAFE; }
    int store = -1, tmp = -1;
    bool store_exists = fstatat(profile, descriptor->store_name, &status, AT_SYMLINK_NOFOLLOW) == 0;
    bool tmp_exists = fstatat(profile, "tmp", &status, AT_SYMLINK_NOFOLLOW) == 0;
    bool store_safe = !store_exists || spaces_safe_directory_at(profile, descriptor->store_name, owner, &store);
    bool tmp_safe = !tmp_exists || spaces_safe_directory_at(profile, "tmp", owner, &tmp);
    spaces_provider_profile_state_t result;
    if (!store_safe || !tmp_safe) result = SPACES_PROVIDER_PROFILE_UNSAFE;
    else if (store_exists && tmp_exists) result = SPACES_PROVIDER_PROFILE_READY;
    else if ((store_exists && !spaces_directory_empty(store)) || (tmp_exists && !spaces_directory_empty(tmp))) result = SPACES_PROVIDER_PROFILE_UNSAFE;
    else result = SPACES_PROVIDER_PROFILE_PARTIAL;
    if (store >= 0) close(store); if (tmp >= 0) close(tmp); close(profile); return result;
}

spaces_provider_profile_state_t spaces_prepare_provider_profile_layout(
    const spaces_provider_profile_descriptor_t *descriptor, const char *home, uid_t owner,
    spaces_provider_profile_post_create_hook_t hook, void *context) {
    spaces_provider_profile_state_t state = spaces_provider_profile_state(descriptor, home, owner);
    if (state == SPACES_PROVIDER_PROFILE_READY || state == SPACES_PROVIDER_PROFILE_UNSAFE) return state;
    char *leaf = NULL; int parent = -1; if (!spaces_open_profile_parent(home, &leaf, &parent)) return SPACES_PROVIDER_PROFILE_UNSAFE;
    if (state == SPACES_PROVIDER_PROFILE_ABSENT && mkdirat(parent, leaf, 0700) != 0) { close(parent); free(leaf); return SPACES_PROVIDER_PROFILE_UNSAFE; }
    int profile = -1; bool safe = spaces_safe_directory_at(parent, leaf, owner, &profile); close(parent); free(leaf);
    if (!safe) return SPACES_PROVIDER_PROFILE_UNSAFE;
    const char *children[] = { descriptor->store_name, "tmp" };
    for (size_t index = 0; index < 2; ++index) {
        struct stat status;
        if (fstatat(profile, children[index], &status, AT_SYMLINK_NOFOLLOW) != 0 && (errno != ENOENT || mkdirat(profile, children[index], 0700) != 0)) { close(profile); return SPACES_PROVIDER_PROFILE_UNSAFE; }
        int child = -1; if (!spaces_safe_directory_at(profile, children[index], owner, &child)) { close(profile); return SPACES_PROVIDER_PROFILE_UNSAFE; } close(child);
    }
    close(profile); if (hook) hook(home, context); return spaces_provider_profile_state(descriptor, home, owner);
}

bool spaces_resolve_provider_profile(
    const spaces_provider_profile_descriptor_t *descriptor, const char *user_home, uid_t owner,
    bool create, char **home, char **tmp) {
    if (!descriptor || !descriptor->root_name ||
        (strcmp(descriptor->root_name, "Codex") != 0 && strcmp(descriptor->root_name, "ClaudeCode") != 0) ||
        !user_home || user_home[0] != '/' || !home || !tmp) return false;
    *home = NULL; *tmp = NULL;
    if (asprintf(home, "%s/Library/Application Support/Spaces/ProviderState/%s/default-v1", user_home, descriptor->root_name) < 0 || asprintf(tmp, "%s/tmp", *home) < 0) { free(*home); free(*tmp); *home = NULL; *tmp = NULL; return false; }
    spaces_provider_profile_state_t state = spaces_provider_profile_state(descriptor, *home, owner);
    if (create && state != SPACES_PROVIDER_PROFILE_READY) {
        if (!spaces_prepare_provider_profile_ancestors(descriptor, user_home, owner)) {
            free(*home); free(*tmp); *home = NULL; *tmp = NULL; return false;
        }
        state = spaces_prepare_provider_profile_layout(descriptor, *home, owner, NULL, NULL);
    }
    if (state != SPACES_PROVIDER_PROFILE_READY) { free(*home); free(*tmp); *home = NULL; *tmp = NULL; return false; }
    return true;
}

#include "SpacesLocalProviderProfile.h"

#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *configuration_name(const char *selector) {
    if (!selector) return NULL;
    if (strcmp(selector, "spaces.provider-state.codex.local-user.v1") == 0)
        return ".codex";
    if (strcmp(selector, "spaces.provider-state.claude-code.local-user.v1") == 0)
        return ".claude";
    return NULL;
}

static spaces_local_provider_profile_status_t filesystem_error(int error) {
    switch (error) {
        case ENOENT: return SPACES_LOCAL_PROVIDER_PROFILE_MISSING;
        case EACCES: case EPERM: return SPACES_LOCAL_PROVIDER_PROFILE_PERMISSION_DENIED;
        case ELOOP: case ENOTDIR: case ENAMETOOLONG:
            return SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE;
        default: return SPACES_LOCAL_PROVIDER_PROFILE_SYSTEM_ERROR;
    }
}

static bool reset_outputs(char **home, char **configuration) {
    if (home) *home = NULL;
    if (configuration) *configuration = NULL;
    return home && configuration && home != configuration;
}

/* Do not canonicalize with realpath: that would hide symlink ancestors. */
static bool canonical_absolute_path(const char *path) {
    if (!path || path[0] != '/') return false;
    if (!path[1]) return true;
    const char *component = path + 1;
    while (*component) {
        const char *end = strchr(component, '/');
        size_t length = end ? (size_t)(end - component) : strlen(component);
        if (length == 0 || (length == 1 && component[0] == '.')
            || (length == 2 && component[0] == '.' && component[1] == '.')) return false;
        if (!end) return true;
        component = end + 1;
        if (!*component) return false;
    }
    return false;
}

static spaces_local_provider_profile_status_t open_home(const char *path, int *output) {
    *output = -1;
    if (!canonical_absolute_path(path)) return SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE;
    char *components = strdup(path);
    if (!components) return SPACES_LOCAL_PROVIDER_PROFILE_SYSTEM_ERROR;
    int directory = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (directory < 0) {
        int error = errno;
        free(components);
        return filesystem_error(error);
    }
    char *context = NULL;
    for (char *component = strtok_r(components, "/", &context); component;
         component = strtok_r(NULL, "/", &context)) {
        int next = openat(directory, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
        int error = errno;
        close(directory);
        if (next < 0) {
            free(components);
            return filesystem_error(error);
        }
        directory = next;
    }
    free(components);
    *output = directory;
    return SPACES_LOCAL_PROVIDER_PROFILE_READY;
}

static spaces_local_provider_profile_status_t check_directory(int directory, uid_t owner) {
    struct stat metadata;
    if (fstat(directory, &metadata) != 0) return filesystem_error(errno);
    if (!S_ISDIR(metadata.st_mode) || metadata.st_uid != owner
        || (metadata.st_mode & (S_IWGRP | S_IWOTH)) != 0)
        return SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE;
    return SPACES_LOCAL_PROVIDER_PROFILE_READY;
}

static spaces_local_provider_profile_status_t resolve_at(
    const char *selector, const char *home, uid_t owner,
    char **resolved_home, char **configuration) {
    if (!reset_outputs(resolved_home, configuration))
        return SPACES_LOCAL_PROVIDER_PROFILE_INVALID_ARGUMENT;
    const char *name = configuration_name(selector);
    if (!name) return SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR;
    int directory;
    spaces_local_provider_profile_status_t status = open_home(home, &directory);
    if (status != SPACES_LOCAL_PROVIDER_PROFILE_READY) return status;
    status = check_directory(directory, owner);
    if (status == SPACES_LOCAL_PROVIDER_PROFILE_READY) {
        int store = openat(directory, name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
        if (store < 0) status = filesystem_error(errno);
        else {
            status = check_directory(store, owner);
            close(store);
        }
    }
    close(directory);
    if (status != SPACES_LOCAL_PROVIDER_PROFILE_READY) return status;
    char *home_copy = strdup(home);
    char *store_path = NULL;
    if (!home_copy || asprintf(&store_path, "%s%s%s", home,
            strcmp(home, "/") == 0 ? "" : "/", name) < 0) {
        free(home_copy);
        free(store_path);
        return SPACES_LOCAL_PROVIDER_PROFILE_SYSTEM_ERROR;
    }
    *resolved_home = home_copy;
    *configuration = store_path;
    return SPACES_LOCAL_PROVIDER_PROFILE_READY;
}

spaces_local_provider_profile_status_t spaces_resolve_local_provider_profile(
    const char *selector, char **home, char **configuration) {
    if (!reset_outputs(home, configuration)) return SPACES_LOCAL_PROVIDER_PROFILE_INVALID_ARGUMENT;
    if (!configuration_name(selector)) return SPACES_LOCAL_PROVIDER_PROFILE_UNKNOWN_SELECTOR;
    uid_t owner = geteuid();
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t size = suggested > 0 && suggested <= 1048576 ? (size_t)suggested : 16384;
    for (;;) {
        char *buffer = malloc(size);
        if (!buffer) return SPACES_LOCAL_PROVIDER_PROFILE_SYSTEM_ERROR;
        struct passwd account;
        struct passwd *result = NULL;
        int error = getpwuid_r(owner, &account, buffer, size, &result);
        if (error == ERANGE && size < 1048576) {
            free(buffer);
            size = size > 524288 ? 1048576 : size * 2;
            continue;
        }
        spaces_local_provider_profile_status_t status = SPACES_LOCAL_PROVIDER_PROFILE_LOOKUP_FAILED;
        if (error == 0 && result && result->pw_uid == owner && result->pw_dir)
            status = resolve_at(selector, result->pw_dir, owner, home, configuration);
        free(buffer);
        return status;
    }
}

#if DEBUG
spaces_local_provider_profile_status_t spaces_resolve_local_provider_profile_at_for_testing(
    const char *selector, const char *home, uid_t owner,
    char **resolved_home, char **configuration) {
    return resolve_at(selector, home, owner, resolved_home, configuration);
}
#endif

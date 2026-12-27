#include "worker-spawn-codex-local-account.h"

#include "SpacesLocalProviderRuntimeProfile.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <sys/stat.h>
#include <unistd.h>

static const char local_selector[] = "spaces.provider-state.codex.local-user.v1";

bool spaces_spawn_codex_build_local_account_environment(
    char storage[SPACES_CODEX_LOCAL_ACCOUNT_STORAGE_COUNT]
                [SPACES_CODEX_LOCAL_ACCOUNT_VALUE_CAPACITY],
    char *environment[SPACES_CODEX_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1]
) {
    if (storage == NULL || environment == NULL) return false;
#if SPACES_WORKER_SPAWN_TEST_SEAM
    int home_written = snprintf(storage[0], sizeof(storage[0]), "HOME=/fixture/local-home");
    int codex_written = snprintf(storage[1], sizeof(storage[1]), "CODEX_HOME=/fixture/local-home/.codex");
    int temporary_written = snprintf(storage[2], sizeof(storage[2]), "TMPDIR=/fixture/spaces/tmp");
#else
    char *configuration = NULL;
    char *temporary = NULL;
    if (spaces_resolve_local_provider_runtime_profile(
            local_selector, &configuration, &temporary)
        != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY
        || configuration == NULL || temporary == NULL) {
        free(configuration);
        free(temporary);
        return false;
    }
    const char suffix[] = "/.codex";
    size_t configuration_length = strlen(configuration);
    size_t suffix_length = sizeof(suffix) - 1;
    bool valid = configuration_length > suffix_length
        && strcmp(configuration + configuration_length - suffix_length, suffix) == 0;
    if (valid) configuration[configuration_length - suffix_length] = '\0';
    int home_written = valid ? snprintf(storage[0], sizeof(storage[0]), "HOME=%s", configuration) : -1;
    int codex_written = valid ? snprintf(storage[1], sizeof(storage[1]), "CODEX_HOME=%s/.codex", configuration) : -1;
    int temporary_written = valid ? snprintf(storage[2], sizeof(storage[2]), "TMPDIR=%s", temporary) : -1;
    free(configuration);
    free(temporary);
#endif
    if (home_written <= 0 || home_written >= (int)sizeof(storage[0])
        || codex_written <= 0 || codex_written >= (int)sizeof(storage[1])
        || temporary_written <= 0 || temporary_written >= (int)sizeof(storage[2])) return false;
    environment[0] = storage[0];
    environment[1] = storage[1];
    environment[2] = "LANG=C";
    environment[3] = "NO_COLOR=1";
    environment[4] = "PATH=/usr/bin:/bin";
    environment[5] = storage[2];
    environment[6] = NULL;
    return true;
}

bool spaces_spawn_codex_observer_socket_is_safe(const char *socket_path) {
    if (socket_path == NULL || socket_path[0] != '/' || strlen(socket_path) >= PATH_MAX)
        return false;
#if SPACES_WORKER_SPAWN_TEST_SEAM
    char parent[PATH_MAX];
    snprintf(parent, sizeof(parent), "%s", socket_path);
    char *slash = strrchr(parent, '/');
    if (slash == NULL || slash == parent) return false;
    *slash = '\0';
    struct stat status;
    return lstat(parent, &status) == 0 && S_ISDIR(status.st_mode)
        && status.st_uid == geteuid() && (status.st_mode & 0777) == 0700;
#else
    char *configuration = NULL;
    char *temporary = NULL;
    if (spaces_resolve_local_provider_runtime_profile(
            local_selector, &configuration, &temporary)
        != SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY || temporary == NULL) {
        free(configuration); free(temporary); return false;
    }
    free(configuration);
    char parent[PATH_MAX], canonical_parent[PATH_MAX], canonical_temporary[PATH_MAX];
    snprintf(parent, sizeof(parent), "%s", socket_path);
    char *slash = strrchr(parent, '/');
    bool valid = slash != NULL && slash != parent;
    if (valid) *slash = '\0';
    struct stat status;
    valid = valid && realpath(parent, canonical_parent) != NULL
        && realpath(temporary, canonical_temporary) != NULL
        && strncmp(canonical_parent, canonical_temporary, strlen(canonical_temporary)) == 0
        && canonical_parent[strlen(canonical_temporary)] == '/'
        && lstat(canonical_parent, &status) == 0 && S_ISDIR(status.st_mode)
        && status.st_uid == geteuid() && (status.st_mode & 0777) == 0700;
    free(temporary);
    return valid;
#endif
}

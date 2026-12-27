#ifndef SPACES_WORKER_SPAWN_CODEX_LOCAL_ACCOUNT_H
#define SPACES_WORKER_SPAWN_CODEX_LOCAL_ACCOUNT_H

#include <stdbool.h>

#define SPACES_CODEX_LOCAL_ACCOUNT_ENVIRONMENT_COUNT 6
#define SPACES_CODEX_LOCAL_ACCOUNT_STORAGE_COUNT 3
#define SPACES_CODEX_LOCAL_ACCOUNT_VALUE_CAPACITY 4096

bool spaces_spawn_codex_build_local_account_environment(
    char storage[SPACES_CODEX_LOCAL_ACCOUNT_STORAGE_COUNT]
                [SPACES_CODEX_LOCAL_ACCOUNT_VALUE_CAPACITY],
    char *environment[SPACES_CODEX_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1]);

bool spaces_spawn_codex_observer_socket_is_safe(const char *socket_path);

#endif

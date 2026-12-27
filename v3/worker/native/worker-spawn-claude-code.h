#ifndef SPACES_WORKER_SPAWN_CLAUDE_CODE_H
#define SPACES_WORKER_SPAWN_CLAUDE_CODE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define SPACES_CLAUDE_CODE_ENVIRONMENT_COUNT 6
#define SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY 22
#define SPACES_CLAUDE_CODE_ENROLLMENT_ENVIRONMENT_COUNT 9
#define SPACES_CLAUDE_CODE_ENROLLMENT_STORAGE_COUNT 6
#define SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY 4096

const char *spaces_spawn_claude_code_executable(void);
const char *spaces_spawn_claude_code_requirement(void);
const char *spaces_spawn_claude_code_identifier(void);
const char *spaces_spawn_claude_code_team(void);
const uint8_t *spaces_spawn_claude_code_pinned_cdhash(void);
const char *spaces_spawn_claude_code_full_cdhash(void);
bool spaces_spawn_claude_code_provider_home_is_safe(const char *home);
bool spaces_spawn_claude_code_workspace_is_safe(const char *workspace);
bool spaces_spawn_claude_code_ref_is_safe(const char *value, size_t maximum);
bool spaces_spawn_claude_code_build_argv(
    const char *model_ref, const char *resume_ref,
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]);
bool spaces_spawn_claude_code_build_account_probe_argv(
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]);
bool spaces_spawn_claude_code_build_login_argv(
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]);
bool spaces_spawn_claude_code_build_environment(
    const char *home, char storage[3][4096],
    char *environment[SPACES_CLAUDE_CODE_ENVIRONMENT_COUNT + 1]);
bool spaces_spawn_claude_code_build_enrollment_environment(
    const char *home, const char *browser_path, const char *socket_path,
    uint64_t generation,
    char storage[SPACES_CLAUDE_CODE_ENROLLMENT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY],
    char *environment[SPACES_CLAUDE_CODE_ENROLLMENT_ENVIRONMENT_COUNT + 1]);

#endif

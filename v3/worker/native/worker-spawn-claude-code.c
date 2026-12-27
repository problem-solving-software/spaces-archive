#include "worker-spawn-claude-code.h"
#include "worker-installed-image-policy.h"

#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef SPACES_WORKER_SPAWN_TEST_SEAM
#define SPACES_WORKER_SPAWN_TEST_SEAM 0
#endif

#if SPACES_WORKER_SPAWN_TEST_SEAM && defined(SPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE)
#define SPACES_CLAUDE_CODE_EXECUTABLE SPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE
#else
#define SPACES_CLAUDE_CODE_EXECUTABLE "/opt/homebrew/Caskroom/claude-code/2.1.236/claude"
#endif

static const char requirement[] = "anchor apple generic and identifier \"com.anthropic.claude-code\" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"TEAM000001\"";
static const uint8_t pinned_cdhash[20] = {
    0x7e, 0x19, 0x6c, 0x96, 0x2f, 0xe4, 0xfb, 0x0c, 0xd7, 0x0b,
    0x2d, 0xff, 0x52, 0x7a, 0x64, 0xad, 0x61, 0x4c, 0xe0, 0x05
};
static const char full_cdhash[] =
    "7e196c962fe4fb0cd70b2dff527a64ad614ce005892f9e954b610d76f3ef258d";

const char *spaces_spawn_claude_code_executable(void) { return SPACES_CLAUDE_CODE_EXECUTABLE; }
const char *spaces_spawn_claude_code_requirement(void) { return requirement; }
const char *spaces_spawn_claude_code_identifier(void) { return "com.anthropic.claude-code"; }
const char *spaces_spawn_claude_code_team(void) { return "TEAM000001"; }
const uint8_t *spaces_spawn_claude_code_pinned_cdhash(void) { return pinned_cdhash; }
const char *spaces_spawn_claude_code_full_cdhash(void) { return full_cdhash; }

static bool exact_private_directory(const char *path) {
    struct stat status;
    return spaces_worker_path_has_no_symlink_components(path)
        && lstat(path, &status) == 0 && S_ISDIR(status.st_mode)
        && status.st_uid == geteuid() && (status.st_mode & 07777) == 0700;
}

bool spaces_spawn_claude_code_provider_home_is_safe(const char *home) {
    if (home == NULL || home[0] != '/' || strcmp(home, "/") == 0
        || !exact_private_directory(home)) return false;
    char child[PATH_MAX];
    int written = snprintf(child, sizeof(child), "%s/.claude", home);
    if (written <= 0 || (size_t)written >= sizeof(child) || !exact_private_directory(child)) return false;
    written = snprintf(child, sizeof(child), "%s/tmp", home);
    return written > 0 && (size_t)written < sizeof(child) && exact_private_directory(child);
}

bool spaces_spawn_claude_code_workspace_is_safe(const char *workspace) {
    struct stat status;
    return workspace != NULL && workspace[0] == '/' && strcmp(workspace, "/") != 0
        && spaces_worker_path_has_no_symlink_components(workspace)
        && lstat(workspace, &status) == 0 && S_ISDIR(status.st_mode);
}

bool spaces_spawn_claude_code_ref_is_safe(const char *value, size_t maximum) {
    if (value == NULL) return false;
    size_t length = strlen(value);
    if (length == 0 || length > maximum) return false;
    for (size_t index = 0; index < length; index += 1) {
        unsigned char byte = (unsigned char)value[index];
        bool safe = (byte >= 'A' && byte <= 'Z') || (byte >= 'a' && byte <= 'z')
            || (byte >= '0' && byte <= '9') || (index > 0 && (byte == '.' || byte == '_' || byte == '-'));
        if (!safe) return false;
    }
    return true;
}

bool spaces_spawn_claude_code_build_argv(
    const char *model_ref, const char *resume_ref,
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]
) {
    if (!spaces_spawn_claude_code_ref_is_safe(model_ref, 64)
        || (resume_ref != NULL && !spaces_spawn_claude_code_ref_is_safe(resume_ref, 128))) return false;
    const char *fixed[] = {
        spaces_spawn_claude_code_executable(), "--print", "--input-format", "stream-json",
        "--output-format", "stream-json", "--verbose", "--replay-user-messages",
        "--permission-prompt-tool", "stdio", "--permission-mode", "default",
        "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "user",
        "--safe-mode", "--model", model_ref
    };
    size_t count = sizeof(fixed) / sizeof(fixed[0]);
    for (size_t index = 0; index < count; index += 1) argv[index] = (char *)fixed[index];
    if (resume_ref != NULL) { argv[count++] = "--resume"; argv[count++] = (char *)resume_ref; }
    argv[count] = NULL;
    return true;
}

bool spaces_spawn_claude_code_build_account_probe_argv(
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]
) {
    const char *fixed[] = {
        spaces_spawn_claude_code_executable(), "auth", "status", "--json", NULL,
    };
    for (size_t index = 0; fixed[index] != NULL; index += 1) {
        argv[index] = (char *)fixed[index];
    }
    argv[4] = NULL;
    return true;
}

bool spaces_spawn_claude_code_build_login_argv(
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]
) {
    if (argv == NULL) return false;
    argv[0] = (char *)spaces_spawn_claude_code_executable();
    argv[1] = "auth";
    argv[2] = "login";
    argv[3] = "--claudeai";
    argv[4] = NULL;
    return true;
}

static bool bounded_absolute_value(const char *value) {
    if (value == NULL || value[0] != '/') return false;
    size_t length = strnlen(value, SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY);
    if (length == 0 || length >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY) return false;
    for (size_t index = 0; index < length; index += 1) {
        unsigned char byte = (unsigned char)value[index];
        if (byte < 0x20 || byte == 0x7f) return false;
    }
    return true;
}

bool spaces_spawn_claude_code_build_environment(
    const char *home, char storage[3][4096],
    char *environment[SPACES_CLAUDE_CODE_ENVIRONMENT_COUNT + 1]
) {
    int config = snprintf(storage[0], 4096, "CLAUDE_CONFIG_DIR=%s/.claude", home);
    int home_value = snprintf(storage[1], 4096, "HOME=%s", home);
    int temporary = snprintf(storage[2], 4096, "TMPDIR=%s/tmp", home);
    if (config <= 0 || config >= 4096 || home_value <= 0 || home_value >= 4096
        || temporary <= 0 || temporary >= 4096) return false;
    environment[0] = storage[0]; environment[1] = storage[1];
    environment[2] = "LANG=C"; environment[3] = "NO_COLOR=1";
    environment[4] = "PATH=/usr/bin:/bin"; environment[5] = storage[2];
    environment[6] = NULL;
    return true;
}

bool spaces_spawn_claude_code_build_enrollment_environment(
    const char *home, const char *browser_path, const char *socket_path,
    uint64_t generation,
    char storage[SPACES_CLAUDE_CODE_ENROLLMENT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY],
    char *environment[SPACES_CLAUDE_CODE_ENROLLMENT_ENVIRONMENT_COUNT + 1]
) {
    if (storage == NULL || environment == NULL || generation == 0
        || !bounded_absolute_value(home) || !bounded_absolute_value(browser_path)
        || !bounded_absolute_value(socket_path)) return false;
    char generation_value[32];
    int generation_length = snprintf(generation_value, sizeof(generation_value), "%llu",
        (unsigned long long)generation);
    if (generation_length <= 0 || (size_t)generation_length >= sizeof(generation_value)) return false;
    if (!spaces_spawn_claude_code_build_environment(home, storage, environment)) return false;
    int browser = snprintf(storage[3], SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY,
        "BROWSER=%s", browser_path);
    int socket = snprintf(storage[4], SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY,
        "SPACES_CLAUDE_HANDOFF_SOCKET=%s", socket_path);
    int generation_written = snprintf(storage[5], SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY,
        "SPACES_WORKER_GENERATION=%s", generation_value);
    if (browser <= 0 || (size_t)browser >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY
        || socket <= 0 || (size_t)socket >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY
        || generation_written <= 0 || (size_t)generation_written >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY) return false;
    environment[6] = storage[3]; environment[7] = storage[4]; environment[8] = storage[5];
    environment[9] = NULL;
    return true;
}

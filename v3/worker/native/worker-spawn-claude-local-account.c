#include "worker-spawn-claude-local-account.h"

#include <errno.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Kept out of worker-spawn-claude-code.c so the managed builders the source verifiers pin stay
 * exactly as reviewed. No function here reads the environment or spawns anything. */

static const char local_account_selector[] = "spaces.provider-state.claude-code.local-user.v1";

bool spaces_spawn_claude_code_selects_local_account(const char *selector) {
    return selector != NULL && strcmp(selector, local_account_selector) == 0;
}

bool spaces_spawn_claude_code_build_local_account_probe_argv(
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]
) {
    if (argv == NULL) return false;
    /* Safe mode precedes the subcommand. The probe asks for account status and nothing else. */
    argv[0] = (char *)spaces_spawn_claude_code_executable();
    argv[1] = "--safe-mode";
    argv[2] = "auth";
    argv[3] = "status";
    argv[4] = "--json";
    argv[5] = NULL;
    return true;
}

/* An absolute, control-free path that fits the fixed value capacity. */
static bool bounded_absolute_path(const char *value) {
    if (value == NULL || value[0] != '/') return false;
    size_t length = strnlen(value, SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY);
    if (length == 0 || length >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY) return false;
    for (size_t index = 0; index < length; index += 1) {
        unsigned char byte = (unsigned char)value[index];
        if (byte < 0x20 || byte == 0x7f) return false;
    }
    return true;
}

/* A short account name, not an arbitrary string: no separator, whitespace, '=' or leading '-'
 * can reach the child environment through this value. */
static bool bounded_account_name(const char *value) {
    if (value == NULL) return false;
    size_t length = strnlen(value, SPACES_CLAUDE_LOCAL_ACCOUNT_NAME_CAPACITY);
    if (length == 0 || length >= SPACES_CLAUDE_LOCAL_ACCOUNT_NAME_CAPACITY) return false;
    for (size_t index = 0; index < length; index += 1) {
        unsigned char byte = (unsigned char)value[index];
        bool safe = (byte >= 'A' && byte <= 'Z') || (byte >= 'a' && byte <= 'z')
            || (byte >= '0' && byte <= '9')
            || (index > 0 && (byte == '.' || byte == '_' || byte == '-'));
        if (!safe) return false;
    }
    return true;
}

bool spaces_spawn_claude_local_account_lookup(
    char *home, size_t home_capacity, char *name, size_t name_capacity
) {
    if (home == NULL || name == NULL || home_capacity == 0 || name_capacity == 0) return false;
    home[0] = '\0';
    name[0] = '\0';
    uid_t owner = geteuid();
    long suggested = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t size = suggested > 0 && suggested <= 1048576 ? (size_t)suggested : 16384;
    for (;;) {
        char *buffer = malloc(size);
        if (buffer == NULL) return false;
        struct passwd record;
        struct passwd *account = NULL;
        int error = getpwuid_r(owner, &record, buffer, size, &account);
        if (error == ERANGE && size < 1048576) {
            free(buffer);
            size = size > 524288 ? 1048576 : size * 2;
            continue;
        }
        bool resolved = false;
        if (error == 0 && account != NULL && account->pw_uid == owner
            && account->pw_dir != NULL && account->pw_name != NULL
            && bounded_absolute_path(account->pw_dir) && bounded_account_name(account->pw_name)) {
            size_t home_length = strlen(account->pw_dir);
            size_t name_length = strlen(account->pw_name);
            /* Truncation would yield a different, possibly existing path; refuse instead. */
            if (home_length < home_capacity && name_length < name_capacity) {
                memcpy(home, account->pw_dir, home_length + 1);
                memcpy(name, account->pw_name, name_length + 1);
                resolved = true;
            }
        }
        free(buffer);
        if (!resolved) {
            home[0] = '\0';
            name[0] = '\0';
        }
        return resolved;
    }
}

bool spaces_spawn_claude_code_build_local_account_environment(
    const char *user_home, const char *user_name, const char *managed_temporary,
    char storage[SPACES_CLAUDE_LOCAL_ACCOUNT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY],
    char *environment[SPACES_CLAUDE_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1]
) {
    if (storage == NULL || environment == NULL
        || !bounded_absolute_path(user_home) || !bounded_account_name(user_name)
        || !bounded_absolute_path(managed_temporary)) return false;
    int home_written = snprintf(storage[0], SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY,
        "HOME=%s", user_home);
    int temporary_written = snprintf(storage[1], SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY,
        "TMPDIR=%s", managed_temporary);
    int name_written = snprintf(storage[2], SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY,
        "USER=%s", user_name);
    if (home_written <= 0 || home_written >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY
        || temporary_written <= 0 || temporary_written >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY
        || name_written <= 0 || name_written >= SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY) {
        return false;
    }
    /* No configuration-directory override: the existing account is only reported under the
     * CLI's default configuration and keychain namespace. */
    environment[0] = storage[0];
    environment[1] = "LANG=C";
    environment[2] = "NO_COLOR=1";
    environment[3] = "PATH=/usr/bin:/bin";
    environment[4] = storage[1];
    environment[5] = storage[2];
    environment[6] = NULL;
    return true;
}

bool spaces_spawn_claude_code_build_local_account_probe_environment(
    const char *managed_home,
    char storage[SPACES_CLAUDE_LOCAL_ACCOUNT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY],
    char *environment[SPACES_CLAUDE_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1]
) {
    if (storage == NULL || environment == NULL || !bounded_absolute_path(managed_home)) return false;
    /* Exactly the managed probe's temporary derivation: the Spaces-owned <provider home>/tmp. */
    char managed_temporary[SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY];
    int written = snprintf(managed_temporary, sizeof(managed_temporary), "%s/tmp", managed_home);
    if (written <= 0 || (size_t)written >= sizeof(managed_temporary)) return false;
    /* The account under probe is the effective uid's, never anything the request named. */
    char user_home[SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY];
    char user_name[SPACES_CLAUDE_LOCAL_ACCOUNT_NAME_CAPACITY];
    if (!spaces_spawn_claude_local_account_lookup(
            user_home, sizeof(user_home), user_name, sizeof(user_name))) return false;
    return spaces_spawn_claude_code_build_local_account_environment(
        user_home, user_name, managed_temporary, storage, environment);
}

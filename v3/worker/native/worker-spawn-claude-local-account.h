#ifndef SPACES_WORKER_SPAWN_CLAUDE_LOCAL_ACCOUNT_H
#define SPACES_WORKER_SPAWN_CLAUDE_LOCAL_ACCOUNT_H

#include <stdbool.h>
#include <stddef.h>

#include "worker-spawn-claude-code.h"

/* HOME, LANG, NO_COLOR, PATH, TMPDIR, USER — deliberately without CLAUDE_CONFIG_DIR. */
#define SPACES_CLAUDE_LOCAL_ACCOUNT_ENVIRONMENT_COUNT 6
#define SPACES_CLAUDE_LOCAL_ACCOUNT_STORAGE_COUNT 3
#define SPACES_CLAUDE_LOCAL_ACCOUNT_NAME_CAPACITY 256

/* Local-user account probe seam (spec 05, September 6 2026 amendment).
 *
 * These builders are separate from the managed ones on purpose: the managed argv/environment are
 * pinned byte-for-byte by the source verifiers and must not move. Nothing here spawns, and no
 * caller-supplied HOME, USER, argv or environment is accepted — the account values come from the
 * effective-uid record and the temporary directory from the already-validated Spaces-owned path.
 */

/* Exactly `<claude> --safe-mode auth status --json`. Reports account status only; starts no turn. */
bool spaces_spawn_claude_code_build_local_account_probe_argv(
    char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY]);

/* Closed selector test: only spaces.provider-state.claude-code.local-user.v1 selects this purpose.
 * The Codex local selector, both managed selectors and arbitrary strings or paths return false. */
bool spaces_spawn_claude_code_selects_local_account(const char *selector);

/* Copies the effective uid's home directory and short account name out of the passwd record.
 * Never consults the caller's or the process's HOME/USER, and never truncates: a record that does
 * not fit the supplied capacities fails and leaves both outputs empty. */
bool spaces_spawn_claude_local_account_lookup(
    char *home, size_t home_capacity, char *name, size_t name_capacity);

/* Builds the exact six-value environment. `user_home` and `user_name` must come from the lookup
 * above (or the equivalent resolved account detail); `managed_temporary` is the separately
 * validated Spaces-owned directory. CLAUDE_CONFIG_DIR is never emitted, so the CLI keeps its
 * default configuration and keychain namespace for the existing account. */
bool spaces_spawn_claude_code_build_local_account_environment(
    const char *user_home, const char *user_name, const char *managed_temporary,
    char storage[SPACES_CLAUDE_LOCAL_ACCOUNT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY],
    char *environment[SPACES_CLAUDE_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1]);

/* The one entry point the launch path uses. `managed_home` is the already-validated Spaces-owned
 * provider home the request carried; only its `tmp` child is used, exactly as the managed probe
 * derives TMPDIR. HOME and USER are never taken from it — they come from the effective-uid record
 * through the lookup above, so a caller-supplied path cannot become the account under probe.
 * Fails closed if either the lookup or the composition fails; it never falls back to the managed
 * home, an inherited HOME, or a shared temporary directory. */
bool spaces_spawn_claude_code_build_local_account_probe_environment(
    const char *managed_home,
    char storage[SPACES_CLAUDE_LOCAL_ACCOUNT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY],
    char *environment[SPACES_CLAUDE_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1]);

#endif

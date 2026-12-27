import { afterAll, beforeAll, describe, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The local-user account probe is a distinct launch purpose from the managed probe. Root live
// evidence on Claude 2.1.236 (evidence/mvp/2026-09-06-claude-account-probe) found that
// `--safe-mode auth status --json` reports the existing account only when HOME *and* USER are
// both present, and that an explicit CLAUDE_CONFIG_DIR suppresses it — the default CLI keychain
// namespace must be preserved by omitting that override. These builders encode exactly that,
// and nothing here may perturb the managed builders the verifiers pin byte-for-byte.
let root: string;
let executable: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync("/opt/homebrew/.spaces-claude-local-account."));
  const source = join(root, "local-account.c");
  executable = join(root, "local-account");
  writeFileSync(source, `
#include "worker-spawn-claude-code.h"
#include "worker-spawn-claude-local-account.h"
#include <stdint.h>
#include <string.h>

static int exact(char *const *actual, const char *const *expected) {
  size_t i = 0;
  for (; expected[i]; i++) if (!actual[i] || strcmp(actual[i], expected[i])) return 0;
  return actual[i] == NULL;
}
int main(void) {
  /* Safe mode precedes the subcommand; the probe never sends a prompt or starts a turn. */
  char *probe_argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY] = {0};
  const char *expected[] = {
    "${executable}", "--safe-mode", "auth", "status", "--json", NULL
  };
  if (!spaces_spawn_claude_code_build_local_account_probe_argv(probe_argv)) return 10;
  if (!exact(probe_argv, expected)) return 11;
  if (spaces_spawn_claude_code_build_local_account_probe_argv(NULL)) return 12;

  /* The managed probe argv must remain byte-identical: no --safe-mode, no new flags. */
  char *managed[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY] = {0};
  const char *managed_expected[] = { "${executable}", "auth", "status", "--json", NULL };
  if (!spaces_spawn_claude_code_build_account_probe_argv(managed)) return 13;
  if (!exact(managed, managed_expected)) return 14;

  /* HOME and USER come from the resolved local account; TMPDIR stays Spaces-owned.
   * CLAUDE_CONFIG_DIR is absent by construction. */
  char storage[SPACES_CLAUDE_LOCAL_ACCOUNT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY] = {{0}};
  char *environment[SPACES_CLAUDE_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1] = {0};
  if (!spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "example", "/Users/example/Library/Application Support/Spaces/tmp",
      storage, environment)) return 20;
  const char *env[] = {
    "HOME=/Users/example", "LANG=C", "NO_COLOR=1", "PATH=/usr/bin:/bin",
    "TMPDIR=/Users/example/Library/Application Support/Spaces/tmp", "USER=example", NULL
  };
  if (!exact(environment, env)) return 21;
  for (size_t i = 0; environment[i]; i++) {
    if (strncmp(environment[i], "CLAUDE_CONFIG_DIR=", 18) == 0) return 22;
    if (strncmp(environment[i], "CODEX_HOME=", 11) == 0) return 23;
    if (strncmp(environment[i], "SPACES_", 7) == 0) return 24;
    if (strncmp(environment[i], "ANTHROPIC_", 10) == 0) return 25;
  }

  /* Fail closed on every malformed input rather than substituting a default. */
  if (spaces_spawn_claude_code_build_local_account_environment(
      NULL, "example", "/tmp/managed", storage, environment)) return 30;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "relative", "example", "/tmp/managed", storage, environment)) return 31;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", NULL, "/tmp/managed", storage, environment)) return 32;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "", "/tmp/managed", storage, environment)) return 33;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "example", "relative", storage, environment)) return 34;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "example", NULL, storage, environment)) return 35;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "example", "/tmp/managed", NULL, environment)) return 36;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "example", "/tmp/managed", storage, NULL)) return 37;
  /* A user name is an account name, never an environment-splicing vehicle. */
  const char *rejected_names[] = {
    "ex ample", "ex=ample", "ex\\nample", "ex\\tample", "-example", "ex/ample", "exampl\\x7f",
    ".example", "_example", "ex:ample", "ex\\\\ample", "ex\\"ample", NULL
  };
  for (size_t i = 0; rejected_names[i]; i++) {
    if (spaces_spawn_claude_code_build_local_account_environment(
        "/Users/example", rejected_names[i], "/tmp/managed", storage, environment)) return 40;
  }
  char long_name[SPACES_CLAUDE_LOCAL_ACCOUNT_NAME_CAPACITY + 2];
  memset(long_name, 'a', sizeof(long_name) - 1);
  long_name[sizeof(long_name) - 1] = 0;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", long_name, "/tmp/managed", storage, environment)) return 41;
  char long_path[SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY + 1];
  memset(long_path, 'x', sizeof(long_path) - 1);
  long_path[0] = '/';
  long_path[sizeof(long_path) - 1] = 0;
  if (spaces_spawn_claude_code_build_local_account_environment(
      long_path, "example", "/tmp/managed", storage, environment)) return 42;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example", "example", long_path, storage, environment)) return 43;
  if (spaces_spawn_claude_code_build_local_account_environment(
      "/Users/example\\n", "example", "/tmp/managed", storage, environment)) return 44;

  /* Selection is closed: only the Claude local-user selector reaches this purpose. */
  if (!spaces_spawn_claude_code_selects_local_account(
      "spaces.provider-state.claude-code.local-user.v1")) return 50;
  const char *refused[] = {
    "spaces.provider-state.codex.local-user.v1",
    "spaces.provider-state.claude-code.default.v1",
    "spaces.provider-state.codex.default.v1",
    "spaces.provider-state.claude-code.local-user.v1 ",
    " spaces.provider-state.claude-code.local-user.v1",
    "spaces.provider-state.claude-code.local-user.v1/",
    "spaces.provider-state.claude-code.local-user.v2",
    "SPACES.PROVIDER-STATE.CLAUDE-CODE.LOCAL-USER.V1",
    "/Users/example/.claude", "../.claude", "", NULL
  };
  for (size_t i = 0; refused[i]; i++) {
    if (spaces_spawn_claude_code_selects_local_account(refused[i])) return 51;
  }
  if (spaces_spawn_claude_code_selects_local_account(NULL)) return 52;

  /* The account lookup derives both values from the effective uid record only. It must never
   * consult a caller-supplied or inherited value; a mismatched record fails closed. */
  char home[SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY] = {0};
  char name[SPACES_CLAUDE_LOCAL_ACCOUNT_NAME_CAPACITY] = {0};
  if (!spaces_spawn_claude_local_account_lookup(home, sizeof(home), name, sizeof(name))) return 60;
  if (home[0] != '/' || name[0] == 0) return 61;
  if (spaces_spawn_claude_local_account_lookup(NULL, sizeof(home), name, sizeof(name))) return 62;
  if (spaces_spawn_claude_local_account_lookup(home, 0, name, sizeof(name))) return 63;
  if (spaces_spawn_claude_local_account_lookup(home, sizeof(home), NULL, sizeof(name))) return 64;
  if (spaces_spawn_claude_local_account_lookup(home, sizeof(home), name, 0)) return 65;
  /* A capacity too small for the real record must fail, never truncate into a usable path. */
  char tiny[2] = {0};
  if (spaces_spawn_claude_local_account_lookup(tiny, sizeof(tiny), name, sizeof(name))) return 66;
  if (tiny[0] != 0) return 67;
  return 0;
}
`);
  execFileSync("clang", ["-arch", "arm64", "-DSPACES_WORKER_SPAWN_TEST_SEAM=1",
    `-DSPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE=${JSON.stringify(executable)}`,
    "-I", join(import.meta.dir),
    "-o", executable, source,
    join(import.meta.dir, "worker-spawn-claude-code.c"),
    join(import.meta.dir, "worker-spawn-claude-local-account.c"),
    join(import.meta.dir, "worker-installed-image-policy.c")]);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("bounded Claude local-user account builders", () => {
  test("builds safe-mode argv, HOME/USER environment without CLAUDE_CONFIG_DIR, and fails closed", () => {
    execFileSync(executable);
  });
});

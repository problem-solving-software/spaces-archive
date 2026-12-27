import { afterAll, beforeAll, describe, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let root: string;
let executable: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync("/opt/homebrew/.spaces-claude-builder."));
  const source = join(root, "builder.c");
  executable = join(root, "builder");
  writeFileSync(source, `
#include "worker-spawn-claude-code.h"
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static int exact(char *const *actual, const char *const *expected) {
  size_t i = 0;
  for (; expected[i]; i++) if (!actual[i] || strcmp(actual[i], expected[i])) return 0;
  return actual[i] == NULL;
}
int main(void) {
  char *argv[SPACES_CLAUDE_CODE_ARGUMENT_CAPACITY] = {0};
  const char *expected[] = { "${executable}", "auth", "login", "--claudeai", NULL };
  if (!spaces_spawn_claude_code_build_login_argv(argv) || !exact(argv, expected)) return 10;

  char storage[SPACES_CLAUDE_CODE_ENROLLMENT_STORAGE_COUNT][SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY] = {{0}};
  char *environment[SPACES_CLAUDE_CODE_ENROLLMENT_ENVIRONMENT_COUNT + 1] = {0};
  if (!spaces_spawn_claude_code_build_enrollment_environment(
      "/tmp/claude-home", "/Applications/Spaces.app/Contents/Helpers/SpacesBrowserHandoff",
      "/tmp/spaces-handoff.sock", UINT64_C(47), storage, environment)) return 11;
  const char *env[] = {
    "CLAUDE_CONFIG_DIR=/tmp/claude-home/.claude", "HOME=/tmp/claude-home", "LANG=C", "NO_COLOR=1",
    "PATH=/usr/bin:/bin", "TMPDIR=/tmp/claude-home/tmp",
    "BROWSER=/Applications/Spaces.app/Contents/Helpers/SpacesBrowserHandoff",
    "SPACES_CLAUDE_HANDOFF_SOCKET=/tmp/spaces-handoff.sock", "SPACES_WORKER_GENERATION=47", NULL
  };
  if (!exact(environment, env)) return 12;

  if (spaces_spawn_claude_code_build_login_argv(NULL)) return 20;
  if (spaces_spawn_claude_code_build_enrollment_environment(
      "/tmp/claude-home", "relative", "/tmp/spaces-handoff.sock", 47, storage, environment)) return 21;
  if (spaces_spawn_claude_code_build_enrollment_environment(
      "/tmp/claude-home", "/Applications/Spaces.app/Contents/Helpers/SpacesBrowserHandoff\\n",
      "/tmp/spaces-handoff.sock", 47, storage, environment)) return 22;
  char too_long[SPACES_CLAUDE_CODE_ENVIRONMENT_VALUE_CAPACITY + 1];
  memset(too_long, 'x', sizeof(too_long) - 1); too_long[0] = '/'; too_long[sizeof(too_long) - 1] = 0;
  if (spaces_spawn_claude_code_build_enrollment_environment(
      "/tmp/claude-home", too_long, "/tmp/spaces-handoff.sock", 47, storage, environment)) return 25;
  if (spaces_spawn_claude_code_build_enrollment_environment(
      "/tmp/claude-home", "/Applications/Spaces.app/Contents/Helpers/SpacesBrowserHandoff",
      "/tmp/spaces-handoff.sock", 0, storage, environment)) return 23;
  if (spaces_spawn_claude_code_build_enrollment_environment(
      "/tmp/claude-home", "/Applications/Spaces.app/Contents/Helpers/SpacesBrowserHandoff",
      "/tmp/spaces-handoff.sock", UINT64_MAX, storage, environment) == false) return 24;
  return 0;
}
`);
  execFileSync("clang", ["-arch", "arm64", "-DSPACES_WORKER_SPAWN_TEST_SEAM=1",
    `-DSPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE=${JSON.stringify(executable)}`, "-I", join(import.meta.dir),
    "-o", executable, source, join(import.meta.dir, "worker-spawn-claude-code.c"),
    join(import.meta.dir, "worker-installed-image-policy.c")]);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("bounded Claude enrollment builders", () => {
  test("builds the fixed login argv and exact enrollment environment", () => {
    execFileSync(executable);
  });
});

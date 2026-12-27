import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Codex local-account builder derives the exact six-value environment from the resolver", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-codex-local-builder-"));
  try {
    const runner = join(root, "runner.c");
    const binary = join(root, "runner");
    writeFileSync(runner, String.raw`
#include "worker-spawn-codex-local-account.h"
#include "SpacesLocalProviderRuntimeProfile.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
spaces_local_provider_runtime_profile_status_t spaces_resolve_local_provider_runtime_profile(
 const char *selector, char **configuration, char **temporary) {
  if (strcmp(selector, "spaces.provider-state.codex.local-user.v1") != 0) return 8;
  *configuration = strdup("/Users/example/.codex");
  *temporary = strdup("/private/spaces/tmp");
  return SPACES_LOCAL_PROVIDER_RUNTIME_PROFILE_READY;
}
int main(void) {
 char storage[SPACES_CODEX_LOCAL_ACCOUNT_STORAGE_COUNT][SPACES_CODEX_LOCAL_ACCOUNT_VALUE_CAPACITY];
 char *environment[SPACES_CODEX_LOCAL_ACCOUNT_ENVIRONMENT_COUNT + 1] = {0};
 if (!spaces_spawn_codex_build_local_account_environment(storage, environment)) return 2;
 for (size_t index = 0; environment[index]; index++) puts(environment[index]);
 return 0;
}`);
    execFileSync("clang", [
      "-I", import.meta.dir,
      "-I", join(import.meta.dir, "../../app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/include"),
      runner, join(import.meta.dir, "worker-spawn-codex-local-account.c"), "-o", binary,
    ]);
    const output = execFileSync(binary, { encoding: "utf8" }).trimEnd().split("\n");
    expect(output).toEqual([
      "HOME=/Users/example",
      "CODEX_HOME=/Users/example/.codex",
      "LANG=C",
      "NO_COLOR=1",
      "PATH=/usr/bin:/bin",
      "TMPDIR=/private/spaces/tmp",
    ]);
    expect(output.join("\n")).not.toContain("TOKEN");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

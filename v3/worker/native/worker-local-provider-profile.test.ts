import { describe, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("local provider profile worker seam", () => {
  test("binds selector and effective home through the shared resolver", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spaces-local-profile.")));
    const source = join(root, "driver.c");
    const executable = join(root, "driver");
    writeFileSync(source, `
#include "worker-local-provider-profile.h"
#include "SpacesLocalProviderProfile.h"
#include <sys/stat.h>
#include <unistd.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
static int expect_status(const char *selector, const char *home, int expected) {
  char *resolved = NULL, *configuration = NULL;
  int status = spaces_resolve_local_provider_profile_at_for_testing(
      selector, home, geteuid(), &resolved, &configuration);
  free(resolved); free(configuration);
  return status == expected;
}
int main(void) {
  const char *codex = "spaces.provider-state.codex.local-user.v1";
  const char *claude = "spaces.provider-state.claude-code.local-user.v1";
  char *root = mkdtemp(strdup("${join(root, "home.XXXXXX")}"));
  if (!root) return 10;
  chmod(root, 0700);
  if (!expect_status(codex, root, SPACES_LOCAL_PROVIDER_PROFILE_MISSING)) return 11;
  char config[1024];
  snprintf(config, sizeof(config), "%s/.codex", root);
  if (mkdir(config, 0700) != 0) return 12;
  if (!spaces_worker_validate_local_provider_profile_at_for_testing(codex, root, root, geteuid())) return 13;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(claude, root, root, geteuid())) return 14;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(codex, "/wrong", root, geteuid())) return 15;
  if (spaces_worker_validate_local_provider_profile_at_for_testing("spaces.provider-state.codex.default.v1", root, root, geteuid())) return 16;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(NULL, root, root, geteuid())) return 17;
  if (!expect_status(codex, root, SPACES_LOCAL_PROVIDER_PROFILE_READY)) return 18;
  chmod(config, 0775);
  if (!expect_status(codex, root, SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)) return 19;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(codex, root, root, geteuid())) return 23;
  chmod(config, 0700);
  if (rmdir(config) != 0) return 20;
  char target[1024]; snprintf(target, sizeof(target), "%s/real-codex", root);
  if (mkdir(target, 0700) != 0 || symlink(target, config) != 0) return 21;
  if (!expect_status(codex, root, SPACES_LOCAL_PROVIDER_PROFILE_UNSAFE)) return 22;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(codex, root, root, geteuid())) return 24;
  char claude_config[1024]; snprintf(claude_config, sizeof(claude_config), "%s/.claude", root);
  if (mkdir(claude_config, 0700) != 0) return 25;
  if (!spaces_worker_validate_local_provider_profile_at_for_testing(claude, root, root, geteuid())) return 26;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(claude, root, root, geteuid() + 1)) return 27;
  if (spaces_worker_validate_local_provider_profile_at_for_testing(claude, NULL, root, geteuid())) return 28;
  return 0;
}
`);
    try {
      execFileSync("clang", ["-DDEBUG=1", "-I", join(import.meta.dir), "-I", join(import.meta.dir, "../../app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/include"), "-o", executable, source, join(import.meta.dir, "worker-local-provider-profile.c"), join(import.meta.dir, "../../app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/LocalProviderProfile.c")]);
      try { execFileSync(executable); } catch (error) {
        throw new Error(`local profile driver failed with ${(error as { status?: number }).status ?? "unknown"}`);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

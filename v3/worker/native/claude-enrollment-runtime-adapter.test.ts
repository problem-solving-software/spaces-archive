import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const source = join(root, "app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity");

test("the private enrollment adapter creates only managed enrollment profiles", async () => {
  const dir = await mkdtemp("/tmp/spaces-adapter-");
  const c = join(dir, "harness.c"), binary = join(dir, "harness");
  await writeFile(c, `
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <sys/types.h>
#include "${source}/ProviderProfile.h"
#include <sys/types.h>
typedef struct { unsigned char cdhash[20]; size_t cdhash_length; uint64_t device, inode, size, modification_seconds, modification_nanoseconds; } spaces_codex_sealed_identity_t;
typedef spaces_provider_profile_t spaces_codex_cleanup_profile_t;
typedef struct { uint64_t generation; pid_t child; int input_descriptor, output_descriptor, control_input_descriptor, control_output_descriptor; } spaces_codex_enrollment_child_t;
typedef struct { pid_t child; int input_descriptor, output_descriptor, control_input_descriptor, control_output_descriptor; } spaces_worker_child_t;
static const spaces_provider_profile_descriptor_t spaces_codex_profile_descriptor = {"Codex", ".codex", "spaces.provider-state.codex.default.v1"};
static const spaces_provider_profile_descriptor_t spaces_claude_code_profile_descriptor = {"ClaudeCode", ".claude", "spaces.provider-state.claude-code.default.v1"};
static const char *spaces_codex_provider_state_ref = "spaces.provider-state.codex.default.v1";
static const char *spaces_claude_code_provider_state_ref = "spaces.provider-state.claude-code.default.v1";
static const char *spaces_claude_code_local_user_provider_state_ref = "spaces.provider-state.claude-code.local-user.v1";
static const char *captured_selector; static char captured_home[64]; static bool captured_create; static bool fail_resolution; static uint64_t captured_generation; static const char *captured_mode;
static spaces_worker_child_t spaces_worker_child_empty(void) { return (spaces_worker_child_t){0,-1,-1,-1,-1}; }
static void spaces_codex_cleanup_profile_destroy(spaces_codex_cleanup_profile_t *p) { free(p->provider_home); free(p->temporary_directory); memset(p, 0, sizeof(*p)); }
static bool spaces_resolve_codex_provider_profile(bool create, char **home, char **tmp) { captured_create=create; *home=strdup("/codex"); *tmp=strdup("/codex/tmp"); return true; }
bool spaces_resolve_claude_code_provider_profile(bool create, char **home, char **tmp) { captured_create=create; if (fail_resolution) return false; *home=strdup("/claude"); *tmp=strdup("/claude/tmp"); return true; }
static bool spaces_worker_spawn(spaces_worker_child_t *out, uint64_t generation, const char *runtime, const char *worker_ref, const char *algorithm, const void *key, size_t key_len, const spaces_codex_cleanup_profile_t *profile, const spaces_codex_sealed_identity_t *identity, const char *mode) {
  (void)runtime;(void)worker_ref;(void)algorithm;(void)key;(void)key_len;(void)identity; captured_generation=generation; captured_mode=mode; captured_selector=profile->selector; snprintf(captured_home, sizeof(captured_home), "%s", profile->provider_home); *out=spaces_worker_child_empty(); return true;
}
static bool spaces_worker_child_discard(spaces_worker_child_t *child, uint64_t generation) { (void)child;(void)generation; return true; }
#include "${source}/CodexEnrollmentRuntimeAdapter.inc"
int main(int argc, char **argv) { fail_resolution = argc > 2 && strcmp(argv[2], "fail") == 0; spaces_codex_sealed_identity_t id={0}; spaces_codex_enrollment_child_t child={0}; bool ok=spaces_worker_spawn_codex_enrollment("runtime", 7, argv[1], &id, &child); printf("%d|%s|%s|%d|%llu|%s\\n", ok, captured_selector ?: "", captured_home, captured_create, (unsigned long long)captured_generation, captured_mode ?: ""); return 0; }
`);
  const compiler = Bun.which("clang") ?? "/usr/bin/clang";
  const compile = Bun.spawn([compiler, "-DDEBUG=1", "-I", source, "-I", join(source, "include"), c, "-o", binary], { stdout: "pipe", stderr: "pipe" });
  const compileStatus = await compile.exited;
  if (compileStatus !== 0) throw new Error(await new Response(compile.stderr).text());
  async function invoke(mode: string, flag?: string) {
    const child = Bun.spawn([binary, mode, ...(flag === undefined ? [] : [flag])], { stdout: "pipe", stderr: "pipe" });
    return (await new Response(child.stdout).text()).trim();
  }
  expect(await invoke("--codex-account-probe")).toBe("1|spaces.provider-state.codex.default.v1|/codex|0|7|--codex-account-probe");
  expect(await invoke("--claude-code-account-probe")).toBe("1|spaces.provider-state.claude-code.default.v1|/claude|0|7|--claude-code-account-probe");
  // The local-user lane carries its own selector but the same Spaces-owned profile, and like the
  // managed probe it never creates or repairs anything (create flag 0).
  expect(await invoke("--claude-code-local-account-probe")).toBe("1|spaces.provider-state.claude-code.local-user.v1|/claude|0|7|--claude-code-local-account-probe");
  expect(await invoke("--claude-code-enrollment")).toBe("1|spaces.provider-state.claude-code.default.v1|/claude|1|7|--claude-code-enrollment");
  expect(await invoke("--codex-enrollment")).toBe("1|spaces.provider-state.codex.default.v1|/codex|1|7|--codex-enrollment");
  expect(await invoke("--claude-code-account-probe", "fail")).toBe("0|||0|0|");
  expect(await invoke("--claude-code-enrollment", "fail")).toBe("0|||1|0|");
  expect(await invoke("--unknown")).toBe("0|||0|0|");
  await rm(dir, { recursive: true, force: true });
});

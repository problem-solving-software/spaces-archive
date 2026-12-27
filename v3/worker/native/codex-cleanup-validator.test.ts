import { describe, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

function runHarness(source: string): void {
  const workspace = mkdtempSync(join(tmpdir(), "spaces-codex-cleanup-validator."));
  try {
    const harness = join(workspace, "harness.c");
    const executable = join(workspace, "harness");
    writeFileSync(harness, source);
    execFileSync("clang", ["-I", root, harness, "-o", executable]);
    try { execFileSync(executable); } catch (error) { throw new Error(`harness exit ${(error as { status?: number }).status ?? "unknown"}`); }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

describe("codex cleanup validator snapshot binding", () => {
  test("shared scanner rejects a second callback before unlink and preserves the file", () => {
    runHarness(`
#include "codex-discovery-custody.c"
#include <fcntl.h>
#include <string.h>
#include <unistd.h>
static int calls;
static bool validator(int parent, const char *name, const struct stat *facts, void *context) {
  (void)parent; (void)name; (void)facts; (void)context;
  calls += 1;
  return calls == 1;
}
int main(void) {
  char path[] = "/private/tmp/spaces-cleanup-validator.XXXXXX";
  if (mkdtemp(path) == NULL) return 1;
  int directory = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (directory < 0) return 2;
  int file = openat(directory, "held.json", O_WRONLY | O_CREAT | O_EXCL, 0600);
  if (file < 0) return 3; if (write(file, "{}", 2) != 2) return 4; close(file);
  size_t entries = 0; struct stat before;
  if (fstatat(directory, "held.json", &before, AT_SYMLINK_NOFOLLOW) != 0) return 5;
  bool result = spaces_discovery_cleanup_scan(directory, before.st_dev, 0, &entries, validator, NULL);
  struct stat after;
  char bytes[3] = {0}; int held = openat(directory, "held.json", O_RDONLY | O_NOFOLLOW);
  int read_ok = held >= 0 && read(held, bytes, 2) == 2 && bytes[0] == '{' && bytes[1] == '}';
  if (held >= 0) close(held);
  int status = !result && calls == 2 && read_ok && fstatat(directory, "held.json", &after, AT_SYMLINK_NOFOLLOW) == 0
    && after.st_ino == before.st_ino && after.st_size == before.st_size;
  int removed = unlinkat(directory, "held.json", 0) == 0;
  close(directory); removed = removed && rmdir(path) == 0;
  return status && removed ? 0 : 6;
}
`);
  });

  test("cleanup entry binds the direct retained snapshot, independent of duplicated fd", () => {
    runHarness(`
#include "codex-discovery-custody.c"
#include <fcntl.h>
#include <string.h>
#include <unistd.h>
int main(void) {
  spaces_codex_discovery_custody_t custody;
  if (!spaces_codex_discovery_custody_create(&custody, SPACES_CODEX_DISCOVERY_BODY_SET_SIX)) return 1;
  int duplicate = dup(custody.version_fd); if (duplicate < 0) return 2;
  struct stat actual, altered;
  if (fstatat(duplicate, "InitializeResponse.json", &actual, AT_SYMLINK_NOFOLLOW) != 0) return 3;
  bool accepted = validate_cleanup_entry(duplicate, "InitializeResponse.json", &actual, &custody);
  altered = actual; altered.st_ino += 1;
  bool rejected = !validate_cleanup_entry(duplicate, "InitializeResponse.json", &altered, &custody);
  close(duplicate);
  if (!accepted) return 4; if (!rejected) return 5;
  return spaces_codex_discovery_custody_clear(&custody) ? 0 : 6;
}
`);
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

describe("six-body diagnostic discovery custody", () => {
  test("has a purpose-closed descriptor custody API and all fixed names", () => {
    const header = readFileSync(join(root, "codex-discovery-custody.h"), "utf8");
    const source = readFileSync(join(root, "codex-discovery-custody.c"), "utf8") + header;
    expect(header).toContain("spaces_codex_discovery_custody_create");
    expect(header).toContain("spaces_codex_discovery_custody_take");
    expect(header).toContain("spaces_codex_discovery_custody_clear");
    for (const name of [
      "codex_app_server_protocol.schemas.json",
      "codex_app_server_protocol.v2.schemas.json",
      "ClientRequest.json",
      "ClientNotification.json",
      "ServerNotification.json",
      "v1", "InitializeResponse.json",
    ]) expect(source).toContain(name);
    expect(source).toContain("O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC");
    expect(source).toContain("SPACES_CODEX_DISCOVERY_BODY_COUNT 6");
    expect(source).toContain("SPACES_CODEX_DISCOVERY_MAX_BODY_BYTES");
    expect(source).toContain("unlinkat");
    expect(source).toContain("fstatat");
    expect(source).toContain("AT_SYMLINK_NOFOLLOW");
  });

  test("precreates six files, reads exact bytes, and cleans descriptor-relatively", () => {
    const workspace = mkdtempSync(join(tmpdir(), "spaces-codex-custody-test."));
    try {
      const harness = join(workspace, "harness.c");
      const executable = join(workspace, "harness");
      writeFileSync(harness, `
#include "codex-discovery-custody.h"
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(void) {
  spaces_codex_discovery_custody_t custody;
  if (!spaces_codex_discovery_custody_create(&custody, SPACES_CODEX_DISCOVERY_BODY_SET_SIX)) return 1;
  char root[1024]; strncpy(root, custody.root_path, sizeof(root));
  for (int index = 0; index < 6; index++) {
    const char *body = "{\\"ok\\":true}";
    if (write(custody.body_fd[index], body, strlen(body)) != (ssize_t)strlen(body)) return 2;
  }
  spaces_codex_discovery_body_bytes_t output[6];
  if (!spaces_codex_discovery_custody_take(&custody, output)) return 3;
  for (int index = 0; index < 6; index++) {
    if (output[index].length != 11) return 4;
    free(output[index].bytes);
  }
  spaces_codex_discovery_custody_clear(&custody);
  return access(root, F_OK) == 0 ? 5 : 0;
}
`);
      execFileSync("clang", ["-I", root, join(root, "codex-discovery-custody.c"), harness, "-o", executable]);
      try {
        execFileSync(executable);
      } catch (error) {
        throw new Error(`custody harness failed: ${(error as { status?: number }).status ?? "unknown"}`);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("rejects every fixed-name symlink and inode swap at final named identity", () => {
    const workspace = mkdtempSync(join(tmpdir(), "spaces-codex-custody-replacement-test."));
    try {
      const harness = join(workspace, "harness.c");
      const executable = join(workspace, "harness");
      writeFileSync(harness, `
#include "codex-discovery-custody.h"
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc != 4) return 1;
  int index = atoi(argv[1]);
  const char *name = argv[2];
  spaces_codex_discovery_custody_t custody;
  if (spaces_codex_discovery_custody_create(&custody, SPACES_CODEX_DISCOVERY_BODY_SET_SIX) == false) return 2;
  for (int body = 0; body < 6; body++) {
    if (write(custody.body_fd[body], "{\\\"ok\\\":true}", 11) != 11) return 3;
  }
  int parent = index == 5 ? custody.version_fd : custody.schemas_fd;
  if (unlinkat(parent, name, 0) != 0) return 4;
  if (strcmp(argv[3], "symlink") == 0) {
    if (symlinkat("missing-target", parent, name) != 0) return 5;
  } else {
    int replacement = openat(parent, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (replacement < 0 || write(replacement, "{\\\"ok\\\":true}", 11) != 11) return 6;
    close(replacement);
  }
  spaces_codex_discovery_body_bytes_t output[6];
  if (spaces_codex_discovery_custody_take(&custody, output)) return 7;
  if (unlinkat(parent, name, 0) != 0) return 8;
  return spaces_codex_discovery_custody_clear(&custody) ? 0 : 9;
}
`);
      execFileSync("clang", ["-I", root, join(root, "codex-discovery-custody.c"), harness, "-o", executable]);
      const names = [
        "codex_app_server_protocol.schemas.json", "codex_app_server_protocol.v2.schemas.json",
        "ClientRequest.json", "ClientNotification.json", "ServerNotification.json",
        "InitializeResponse.json",
      ];
      for (const [index, name] of names.entries()) {
        for (const mode of ["symlink", "inode-swap"]) execFileSync(executable, [String(index), name, mode]);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("invalidates cleanup when root, schemas, or v1 names are renamed or replaced", () => {
    const workspace = mkdtempSync(join(tmpdir(), "spaces-codex-custody-directory-replacement-test."));
    try {
      const harness = join(workspace, "harness.c");
      const executable = join(workspace, "harness");
      writeFileSync(harness, `
#include "codex-discovery-custody.h"
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc != 3) return 1;
  spaces_codex_discovery_custody_t custody;
  if (!spaces_codex_discovery_custody_create(&custody, SPACES_CODEX_DISCOVERY_BODY_SET_SIX)) return 2;
  for (int body = 0; body < 6; body++) {
    if (write(custody.body_fd[body], "{\\\"ok\\\":true}", 11) != 11) return 3;
  }
  char root[1024]; strncpy(root, custody.root_path, sizeof(root));
  char renamed[256];
  snprintf(renamed, sizeof(renamed), "%s-away-%ld", custody.root_name, (long)getpid());
  printf("%s\\n%s\\n", root, renamed); fflush(stdout);
  int result = 0;
  if (strcmp(argv[1], "root") == 0) {
    if (renameat(custody.root_parent_fd, custody.root_name, custody.root_parent_fd, renamed) != 0) return 4;
    if (strcmp(argv[2], "replacement") == 0 && mkdirat(custody.root_parent_fd, custody.root_name, 0700) != 0) return 5;
  } else if (strcmp(argv[1], "schemas") == 0) {
    if (renameat(custody.root_fd, "schemas", custody.root_fd, renamed) != 0) return 6;
    if (strcmp(argv[2], "replacement") == 0 && mkdirat(custody.root_fd, "schemas", 0700) != 0) return 7;
  } else {
    if (renameat(custody.schemas_fd, "v1", custody.schemas_fd, renamed) != 0) return 8;
    if (strcmp(argv[2], "replacement") == 0 && mkdirat(custody.schemas_fd, "v1", 0700) != 0) return 9;
  }
  result = spaces_codex_discovery_custody_clear(&custody) ? 10 : 0;
  return result;
}
`);
      execFileSync("clang", ["-I", root, join(root, "codex-discovery-custody.c"), harness, "-o", executable]);
      for (const name of ["root", "schemas", "v1"]) {
        for (const mode of ["missing", "replacement"]) {
          const output = execFileSync(executable, [name, mode], { encoding: "utf8" }).trim();
          const [original, renamed] = output.split("\n");
          if (original === undefined || renamed === undefined) throw new Error("custody harness omitted rename identity");
          const ownerUid = process.getuid?.();
          if (ownerUid === undefined) throw new Error("custody test requires uid support");
          const renamedPath = name === "root"
            ? join(dirname(original), renamed)
            : name === "schemas" ? join(original, renamed) : join(original, "schemas", renamed);
          for (const candidate of [renamedPath, original]) {
            try {
              const stat = lstatSync(candidate);
              if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== ownerUid) {
                throw new Error(`unexpected custody residue: ${candidate}`);
              }
              rmSync(candidate, { recursive: true, force: false });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("cleanup failure is reported instead of releasing a valid custody", () => {
    const workspace = mkdtempSync(join(tmpdir(), "spaces-codex-custody-cleanup-test."));
    const residueNames = () => new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith("spaces-codex-diagnostic.")),
    );
    const residueBefore = residueNames();
    try {
      const harness = join(workspace, "harness.c");
      const executable = join(workspace, "harness");
      writeFileSync(harness, `
#include "codex-discovery-custody.h"
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>
int main(void) {
  spaces_codex_discovery_custody_t custody;
  if (!spaces_codex_discovery_custody_create(&custody, SPACES_CODEX_DISCOVERY_BODY_SET_SIX)) return 1;
  struct stat root_stat;
  if (fstat(custody.root_fd, &root_stat) != 0) return 2;
  printf("%s\\n%llu\\n", custody.root_path, (unsigned long long)root_stat.st_ino); fflush(stdout);
  if (unlinkat(custody.schemas_fd, "ClientRequest.json", 0) != 0) return 2;
  if (mkdirat(custody.schemas_fd, "ClientRequest.json", 0700) != 0) return 3;
  return spaces_codex_discovery_custody_clear(&custody) ? 4 : 0;
}
`);
      execFileSync("clang", ["-I", root, join(root, "codex-discovery-custody.c"), harness, "-o", executable]);
      for (let run = 0; run < 2; run += 1) {
        const ownerUid = process.getuid?.();
        if (ownerUid === undefined) throw new Error("custody test requires uid support");
        let residue: string | undefined;
        let inode: string | undefined;
        try {
          const output = execFileSync(executable, { encoding: "utf8" }).trim().split("\n");
          residue = output[0];
          inode = output[1];
          if (residue === undefined || inode === undefined) throw new Error("custody failure omitted root identity");
          const rootStat = lstatSync(residue);
          if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== ownerUid
            || BigInt(rootStat.ino) !== BigInt(inode)) throw new Error(`unexpected custody root residue: ${residue}`);
          const substituted = join(residue, "schemas", "ClientRequest.json");
          const substitutedStat = lstatSync(substituted);
          if (!substitutedStat.isDirectory() || substitutedStat.isSymbolicLink() || substitutedStat.uid !== ownerUid) {
            throw new Error(`unexpected substituted custody residue: ${substituted}`);
          }
        } finally {
          if (residue !== undefined) {
            const rootStat = lstatSync(residue);
            if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== ownerUid) {
              throw new Error(`refusing unvalidated custody cleanup: ${residue}`);
            }
            const substituted = join(residue, "schemas", "ClientRequest.json");
            try {
              const substitutedStat = lstatSync(substituted);
              if (!substitutedStat.isDirectory() || substitutedStat.isSymbolicLink() || substitutedStat.uid !== ownerUid) {
                throw new Error(`refusing unvalidated substituted cleanup: ${substituted}`);
              }
              rmSync(substituted, { recursive: true, force: false });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            rmSync(residue, { recursive: true, force: false });
          }
        }
      }
      const residueAfter = residueNames();
      expect([...residueAfter].filter((name) => !residueBefore.has(name))).toEqual([]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("rejects a known-entry swap after prevalidation and preserves both trees", () => {
    const workspace = mkdtempSync(join(tmpdir(), "spaces-codex-custody-race-test."));
    try {
      const harness = join(workspace, "harness.c");
      const executable = join(workspace, "harness");
      writeFileSync(harness, `
#include "codex-discovery-custody.h"
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
static const char *mode;
static struct stat original_stat, replacement_stat;
static int check_file(const char *path, const char *expected, ino_t inode) {
  struct stat facts; int fd = open(path, O_RDONLY); char bytes[16] = {0};
  if (fd < 0 || fstat(fd, &facts) != 0 || facts.st_ino != inode
      || read(fd, bytes, strlen(expected)) != (ssize_t)strlen(expected)
      || memcmp(bytes, expected, strlen(expected)) != 0) return 0;
  close(fd); return 1;
}
void spaces_worker_test_before_scan(spaces_codex_discovery_custody_t *c) {
  if (strcmp(mode, "v1") == 0) {
    renameat(c->schemas_fd, "v1", c->schemas_fd, "v1-away");
    mkdirat(c->schemas_fd, "v1", 0700);
    int marker = openat(c->schemas_fd, "v1/marker", O_CREAT | O_WRONLY, 0600);
    write(marker, "replacement", 11); close(marker);
    int replaced = openat(c->schemas_fd, "v1/marker", O_RDONLY); fstat(replaced, &replacement_stat); close(replaced);
  } else {
    renameat(c->schemas_fd, "ClientRequest.json", c->schemas_fd, "ClientRequest-away.json");
    int replacement = openat(c->schemas_fd, "ClientRequest.json", O_CREAT | O_WRONLY, 0600);
    write(replacement, "replacement", 11); fstat(replacement, &replacement_stat); close(replacement);
  }
}
int main(int argc, char **argv) {
  mode = argv[1];
  spaces_codex_discovery_custody_t c;
  if (!spaces_codex_discovery_custody_create(&c, SPACES_CODEX_DISCOVERY_BODY_SET_SIX)) return 1;
  for (int i = 0; i < 6; i++) if (write(c.body_fd[i], "original", 8) != 8) return 2;
  char root[1024]; strncpy(root, c.root_path, sizeof(root));
  if (strcmp(mode, "v1") == 0) {
    int marker = openat(c.version_fd, "marker", O_CREAT | O_WRONLY, 0600);
    write(marker, "original", 8); fstat(marker, &original_stat); close(marker);
  } else {
    fstat(c.body_fd[2], &original_stat);
  }
  if (spaces_codex_discovery_custody_clear(&c)) return 3;
  char path[1024];
  if (strcmp(mode, "v1") == 0) {
    snprintf(path, sizeof(path), "%s/schemas/v1-away/marker", root);
    int marker = open(path, O_RDONLY); char bytes[9] = {0};
    if (marker < 0 || read(marker, bytes, 8) != 8 || strcmp(bytes, "original") != 0
        || !check_file(path, "original", original_stat.st_ino)) return 4;
    close(marker);
    snprintf(path, sizeof(path), "%s/schemas/v1/marker", root);
    if (!check_file(path, "replacement", replacement_stat.st_ino)) return 6;
  } else {
    snprintf(path, sizeof(path), "%s/schemas/ClientRequest-away.json", root);
    int marker = open(path, O_RDONLY); char bytes[9] = {0};
    if (marker < 0 || read(marker, bytes, 8) != 8 || strcmp(bytes, "original") != 0
        || !check_file(path, "original", original_stat.st_ino)) return 5;
    close(marker);
    snprintf(path, sizeof(path), "%s/schemas/ClientRequest.json", root);
    if (!check_file(path, "replacement", replacement_stat.st_ino)) return 7;
  }
  printf("%s\\n", root);
  return 0;
}
`);
      execFileSync("clang", ["-DSPACES_WORKER_TEST_BEFORE_SCAN", "-I", root,
        join(root, "codex-discovery-custody.c"), harness, "-o", executable]);
      for (const mode of ["v1", "file"]) {
        const createdRoot = execFileSync(executable, [mode], { encoding: "utf8" }).trim();
        const rootStat = lstatSync(createdRoot);
        expect(rootStat.isDirectory()).toBe(true);
        expect(rootStat.isSymbolicLink()).toBe(false);
        const ownerUid = process.getuid?.();
        if (ownerUid === undefined) throw new Error("custody test requires uid support");
        expect(rootStat.uid).toBe(ownerUid);
        rmSync(createdRoot, { recursive: true, force: false });
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

/** Pure tuple coverage for the Worker's production ownership predicate. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const native = dirname(fileURLToPath(import.meta.url));
let root = "";
let probe = "";

function accepts(euid: number, owner: number, group: number, mode: number, applications = false) {
  return execFileSync(probe, [String(euid), String(owner), String(group), mode.toString(8), applications ? "1" : "0"], { encoding: "utf8" }).trim() === "1";
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "spaces-worker-policy."));
  const source = join(root, "probe.c");
  probe = join(root, "probe");
  writeFileSync(source, [
    '#include "worker-installed-image-policy.h"',
    '#include <stdint.h>',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    'int main(int argc, char **argv) {',
    '  if (argc != 6) return 2;',
    '  int result = spaces_worker_owner_tuple_is_safe_for_testing(',
    '    (uid_t)strtoul(argv[1], 0, 10), (uid_t)strtoul(argv[2], 0, 10),',
    '    (gid_t)strtoul(argv[3], 0, 10), (uint32_t)strtoul(argv[4], 0, 8),',
    '    strtoul(argv[5], 0, 10) != 0);',
    '  puts(result ? "1" : "0"); return 0;',
    '}',
  ].join("\n"));
  execFileSync("clang", ["-arch", "arm64", "-Os", "-DSPACES_WORKER_INSTALLED_IMAGE_POLICY_TEST_SEAM=1", "-I", native, source, join(native, "worker-installed-image-policy.c"), "-o", probe]);
});

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

describe("Worker installed-image ownership tuples", () => {
  test("retains root and admits only the exact non-root branch", () => {
    expect(accepts(502, 0, 0, 0o755)).toBe(true);
    expect(accepts(502, 0, 80, 0o755, true)).toBe(true);
    expect(accepts(502, 0, 80, 0o775, true)).toBe(true);
    expect(accepts(502, 501, 80, 0o755)).toBe(true);

    for (const tuple of [
      [501, 501, 80, 0o755], [502, 502, 80, 0o755], [502, 501, 20, 0o755],
      [502, 501, 80, 0o775], [502, 501, 80, 0o4755], [502, 501, 80, 0o2755],
      [502, 501, 80, 0o1755],
    ]) expect(accepts(...tuple as [number, number, number, number])).toBe(false);
    expect(accepts(502, 501, 80, 0o755, true)).toBe(false);
    expect(accepts(502, 0, 80, 0o777, true)).toBe(false);
    expect(accepts(502, 0, 80, 0o4755, true)).toBe(false);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeObservationSubmission } from "./observation-submission-protocol.ts";
import { ObservationEvidenceKind, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";

// Native ABI checks; signed peer admission/durable delivery require release fixtures.
describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("native observation submission", () => {
  let directory: string;
  let addon: { submitObservation(...body: unknown[]): number };
  let gate: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "spaces-observation-native-"));
    const path = join(directory, "SpacesWorkerObservation.node");
    execFileSync("clang", ["-arch", "arm64", "-bundle", "-undefined", "dynamic_lookup",
      "-fvisibility=hidden", "-fobjc-arc", "-fblocks", "-Wall", "-Wextra", "-Werror", "-Os",
      "-framework", "Foundation", "-framework", "Security", "-o", path,
      join(import.meta.dir, "../native/worker-observation-client.m"),
      join(import.meta.dir, "../native/worker-observation-submit.m")]);
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", path]);
    const module: { exports: unknown } = { exports: {} };
    process.dlopen(module, path);
    addon = module.exports as typeof addon;
    gate = join(directory, "ObservationSubmissionGate");
    const gateSource = join(directory, "gate.m");
    writeFileSync(gateSource, `#import <Foundation/Foundation.h>\n#import "worker-observation-submit.h"\nint main(int argc, const char **argv) { @autoreleasepool { if (argc != 3) return 9; NSUInteger length = (NSUInteger)strtoull(argv[2], NULL, 10); NSMutableData *body = [NSMutableData dataWithLength:length]; if (length >= 3) { uint8_t *bytes = body.mutableBytes; bytes[0] = (uint8_t)atoi(argv[1]); bytes[2] = 32; } return SpacesWorkerSubmitObservation(body); } }\n`);
    execFileSync("clang", ["-arch", "arm64", "-fobjc-arc", "-fblocks", "-Wall", "-Wextra", "-Werror", "-Os",
      "-framework", "Foundation", "-framework", "Security", "-I", join(import.meta.dir, "../native"),
      "-o", gate, gateSource, join(import.meta.dir, "../native/worker-observation-submit.m")]);
  });
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  test("exports one bounded submission method and refuses malformed arguments", () => {
    expect(Object.keys(addon)).toEqual(["submitObservation"]);
    for (const body of [undefined, "secret", {}, new Uint16Array(80), new Uint8Array(34),
      new Uint8Array(1501), new Uint8Array(35)]) {
      expect(addon.submitObservation(body)).toBe(1);
    }
    expect(addon.submitObservation()).toBe(1);
    expect(addon.submitObservation(new Uint8Array(35), 1)).toBe(1);
  });

  test("an ordinary Bun process cannot report durable acceptance", () => {
    const emitted = encodeObservationSubmission(new Uint8Array(32).fill(9), {
      sourceUid: "obr_018f4a2b7c3e7d90a1b2c3d4e5f60711", providerRef: "claude",
      idempotencyKey: "native-fixture", providerSessionRef: "fixture-session",
      evidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED,
      reportedLaunchClassification: ReportedLaunchClassification.UNKNOWN,
    });
    expect(addon.submitObservation(emitted)).toBe(2);
    const legacy = emitted.slice(0, -1); legacy[0] = 1;
    expect(addon.submitObservation(legacy)).toBe(2);
    const wrongVersion = Uint8Array.from(emitted); wrongVersion[0] = 3;
    expect(addon.submitObservation(wrongVersion)).toBe(1);
    expect(addon.submitObservation(new Uint8Array(83).fill(1, 0, 1))).toBe(1);
  }, 8000);

  test("compiled native gate pins v1 and v2 envelope lengths", () => {
    for (const [version, length, status] of [[1, 82, 1], [1, 83, 2], [1, 1488, 2], [1, 1489, 1],
      [2, 83, 1], [2, 84, 2], [2, 1489, 2], [2, 1490, 1], [3, 84, 1]] as const) {
      const result = Bun.spawnSync([gate, String(version), String(length)]);
      expect(result.exitCode).toBe(status);
    }
    expect(readFileSync(join(import.meta.dir, "../native/worker-observation-submit.m"), "utf8"))
      .toContain("const uint8_t header[3] = {2, 0, 32}");
  });
});

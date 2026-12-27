import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("one-shot observation helper", () => {
  let directory: string;
  let executable: string;
  const args = ["--source", "obr_018f4a2b7c3e7d90a1b2c3d4e5f60711", "--provider", "claude"];
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "spaces-observation-helper-"));
    executable = join(directory, "SpacesObservationHelper");
    execFileSync("clang", ["-arch", "arm64", "-fobjc-arc", "-fblocks", "-Wall", "-Wextra", "-Werror",
      "-Os", "-framework", "Foundation", "-framework", "Security", "-o", executable,
      ...["worker-observation-helper.m", "worker-observation-submit.m", "worker-observation-normalize.m"]
        .map(name => join(import.meta.dir, name))]);
  });
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  test("ignored hook exits cleanly without attempting credentials or exposing payload", () => {
    const result = spawnSync(executable, args, { input: '{"hook_event_name":"Future","prompt":"private"}', encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(""); expect(result.stderr).toBe("");
  });
  test("valid evidence cannot report acceptance from an unsigned helper", () => {
    const result = spawnSync(executable, args, {
      input: '{"hook_event_name":"PermissionRequest","session_id":"fixture","prompt":"private"}', encoding: "utf8",
    });
    expect(result.status).toBe(69);
    expect(result.stdout).toBe(""); expect(result.stderr).toBe("OBSERVATION_UNAVAILABLE\n");
  });
  test("malformed/oversized input and invalid invocation fail with fixed diagnostics", () => {
    for (const input of ["private malformed", "x".repeat(65537)]) {
      const result = spawnSync(executable, args, { input, encoding: "utf8" });
      expect(result.status).toBe(65);
      expect(result.stderr).toBe("OBSERVATION_REFUSED\n"); expect(result.stdout).toBe("");
    }
    expect(spawnSync(executable, ["--source", "bad", "--provider", "claude"], {input: "{}"}).status).toBe(64);
  });
  test("a hook that withholds EOF cannot hang the helper", async () => {
    const child = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {});
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject); child.once("close", resolve);
    });
    child.stdin.write('{"hook_event_name":"Future"}');
    try {
      expect(await exited).toBe(69);
      expect(stderr).toBe("OBSERVATION_UNAVAILABLE\n");
    } finally { child.stdin.destroy(); if (child.exitCode === null) child.kill(); }
  }, 5000);

  test("reports only the normalized launch classification byte from its own environment", () => {
    const stub = join(directory, "observation-submit-stub.m");
    const probe = join(directory, "ObservationClassificationProbe");
    writeFileSync(stub, `#import <Foundation/Foundation.h>\n#include <unistd.h>\n#include <stdint.h>\nint SpacesWorkerSubmitSourceObservation(NSString *sourceUID, NSString *providerRef, NSString *key, NSDictionary *observation, uint8_t classification) { (void)sourceUID; (void)providerRef; (void)key; (void)observation; write(STDOUT_FILENO, &classification, 1); return 0; }\n`);
    execFileSync("clang", ["-arch", "arm64", "-fobjc-arc", "-fblocks", "-Wall", "-Wextra", "-Werror",
      "-Os", "-framework", "Foundation", "-o", probe, join(import.meta.dir, "worker-observation-helper.m"),
      join(import.meta.dir, "worker-observation-normalize.m"), stub]);
    const payload = '{"hook_event_name":"UserPromptSubmit","session_id":"fixture"}';
    const run = (value: string | undefined) => {
      const env = { ...process.env };
      if (value === undefined) delete env.CLAUDE_CODE_ENTRYPOINT;
      else env.CLAUDE_CODE_ENTRYPOINT = value;
      return spawnSync(probe, args, { input: payload, env }).stdout;
    };
    expect(run("claude-desktop")).toEqual(Buffer.from([2]));
    expect(run(undefined)).toEqual(Buffer.from([1]));
    expect(run("cli")).toEqual(Buffer.from([1]));
    // Any local process may spoof the reviewed value; this remains an untrusted report.
    expect(run("claude-desktop")).toEqual(Buffer.from([2]));
  });
});

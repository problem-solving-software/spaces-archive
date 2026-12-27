import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("native Codex lifecycle boundary", () => {
  let directory: string;
  let probe: string;
  let executable: string;
  const source = "obr_018f4a2b7c3e7d90a1b2c3d4e5f60711";
  const events = {
    SessionStart: "session_started", UserPromptSubmit: "input_submitted",
    PermissionRequest: "permission_requested", Stop: "response_stopped", SessionEnd: "session_ended",
  };
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "spaces-codex-observation-"));
    probe = join(directory, "probe");
    executable = join(directory, "helper");
    const stub = join(directory, "submit.m");
    writeFileSync(stub, `#import <Foundation/Foundation.h>
#import "worker-observation-submit.h"
int SpacesWorkerSubmitSourceObservation(NSString *sourceUID, NSString *providerRef, NSString *key,
 NSDictionary *observation, uint8_t classification) {
 NSDictionary *capture = @{ @"source": sourceUID, @"provider": providerRef, @"key": key,
   @"observation": observation, @"classification": @(classification) };
 NSData *data = [NSJSONSerialization dataWithJSONObject:capture options:0 error:nil];
 [[NSFileHandle fileHandleWithStandardOutput] writeData:data];
 return 0;
}
`);
    const common = ["-arch", "arm64", "-fobjc-arc", "-fblocks", "-Wall", "-Wextra", "-Werror",
      "-Os", "-framework", "Foundation", "-framework", "Security", "-I", import.meta.dir,
      join(import.meta.dir, "worker-observation-helper.m"), join(import.meta.dir, "worker-observation-normalize.m")];
    execFileSync("clang", [...common, stub, "-o", probe]);
    execFileSync("clang", [...common, join(import.meta.dir, "worker-observation-submit.m"), "-o", executable]);
  });
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });
  function run(input: string | Buffer, provider = "codex", binary = probe) {
    return spawnSync(binary, ["--source", source, "--provider", provider], {
      input, encoding: "utf8", timeout: 3000,
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" },
    });
  }
  function payload(event = "SessionStart", extra: Record<string, unknown> = {}) {
    return JSON.stringify({ hook_event_name: event, session_id: "fixture", ...extra });
  }
  for (const [event, normalized] of Object.entries(events)) test(`forwards only ${event} evidence with Codex identity`, () => {
    const result = run(payload(event, {
      prompt: "private prompt", cwd: "/private/cwd", transcript_path: "/private/transcript",
      tool_input: { command: "private command" }, last_assistant_message: "private answer",
      provider: "claude", classification: 2, source: "spoof", turn_id: "foreign-turn",
    }));
    expect(result.status).toBe(0); expect(result.stderr).toBe("");
    const capture = JSON.parse(result.stdout);
    expect(capture).toEqual({ source, provider: "codex", key: expect.any(String),
      observation: { providerSessionRef: "fixture", event: normalized }, classification: 1 });
    expect(capture.key).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  });
  test("provider discrimination preserves Claude notifications and launch classification", () => {
    const input = payload("Notification", { notification_type: "permission_prompt" });
    const codex = run(input);
    expect(codex.status).toBe(0); expect(codex.stdout).toBe(""); expect(codex.stderr).toBe("");
    const claude = JSON.parse(run(input, "claude").stdout);
    expect(claude.provider).toBe("claude"); expect(claude.classification).toBe(2);
    expect(claude.observation.event).toBe("permission_requested");
    expect(run(payload(), "other").status).toBe(64);
  });
  test("unsupported lifecycle, subagent and legacy notify events never submit", () => {
    for (const event of ["Future", "Interrupt", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop", "Notification"]) {
      const result = run(payload(event));
      expect(result.status).toBe(0); expect(result.stdout).toBe(""); expect(result.stderr).toBe("");
    }
    const legacy = run(JSON.stringify({ type: "agent-turn-complete", "thread-id": "fixture" }));
    expect(legacy.status).toBe(0); expect(legacy.stdout).toBe("");
  });
  test("child markers cannot change parent lifecycle state", () => {
    for (const event of Object.keys(events)) for (const marker of ["agent_id", "agent_type"]) {
      const result = run(payload(event, { [marker]: "child" }));
      expect(result.status).toBe(0); expect(result.stdout).toBe(""); expect(result.stderr).toBe("");
    }
    expect(run(payload("Stop", { agent_id: "", agent_type: "" })).status).toBe(0);
    expect(JSON.parse(run(payload("Stop", { agent_id: "", agent_type: "" })).stdout).observation.event)
      .toBe("response_stopped");
    for (const marker of ["agent_id", "agent_type"]) for (const value of [null, 7, {}, []]) {
      const result = run(payload("Stop", { [marker]: value }));
      expect(result.status).toBe(0); expect(result.stdout).toBe(""); expect(result.stderr).toBe("");
    }
  });
  test("malformed input, UTF-8 and session references fail with content-free diagnostics", () => {
    for (const input of ["private malformed", "[]", '\uFEFF{}', '{"hook_event_name":"Stop",}',
      Buffer.from([0xff]), ...["", "bad\nreference", "bad\u007freference", "bad\u0085reference", 5, null,
        "é".repeat(513)].map(session_id => payload("Stop", { session_id }))]) {
      const result = run(input);
      expect(result.status).toBe(65); expect(result.stdout).toBe("");
      expect(result.stderr).toBe("OBSERVATION_REFUSED\n");
    }
  });
  test("bounds input at 64KiB and session references at 1024 UTF-8 bytes", () => {
    const reference = "é".repeat(512);
    const input = payload("Stop", { session_id: reference });
    const exact = input + " ".repeat(65536 - Buffer.byteLength(input));
    const accepted = run(exact);
    expect(accepted.status).toBe(0);
    expect(JSON.parse(accepted.stdout).observation.providerSessionRef).toBe(reference);
    const oversized = run(exact + " ");
    expect(oversized.status).toBe(65); expect(oversized.stdout).toBe("");
    expect(oversized.stderr).toBe("OBSERVATION_REFUSED\n");
  });
  test("valid Codex evidence cannot submit from an unsigned helper", () => {
    const result = run(payload("PermissionRequest", { prompt: "private" }), "codex", executable);
    expect(result.status).toBe(69); expect(result.stdout).toBe("");
    expect(result.stderr).toBe("OBSERVATION_UNAVAILABLE\n");
  });
});

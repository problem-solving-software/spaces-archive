import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { runCLI } from "../cli/src/diagnostics.ts";
import { runHost } from "../host/src/diagnostics.ts";
import { runWorker } from "../worker/src/diagnostics.ts";

const cases = [
  ["SpacesHost", runHost],
  ["SpacesWorker", runWorker],
  ["spaces", runCLI],
] as const;

describe.each(cases)("%s diagnostic payload", (component, run) => {
  test("reports an exact deterministic version", () => {
    expect(run(["--version"])).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${component} version=0.1.0 build=1\n`,
    });
  });

  test("reports an exact deterministic self-test", () => {
    expect(run(["--self-test"])).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${component} ok\n`,
    });
  });

  test.each([
    { args: [] },
    { args: ["--unknown"] },
    { args: ["--version", "extra"] },
  ])(
    "rejects unsupported arguments %#",
    ({ args }) => {
      expect(run(args)).toEqual({
        exitCode: 64,
        stderr: `usage: ${component} (--version | --self-test)\n`,
        stdout: "",
      });
    },
  );

  test("keeps every diagnostic channel bounded", () => {
    for (const args of [["--version"], ["--self-test"], ["--unknown"]]) {
      const result = run(args);
      expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(96);
      expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(96);
    }
  });
});

describe("SpacesHost lifecycle probe", () => {
  test("announces readiness and exits cleanly when its supervisor terminates it", async () => {
    const child = Bun.spawn(
      [process.execPath, resolve(import.meta.dir, "../host/src/main.ts"), "--lifecycle-probe"],
      {
        env: { HOME: process.env.HOME ?? "/tmp", PATH: "/usr/bin:/bin" },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    try {
      const reader = child.stdout.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toBe("SpacesHost ready\n");
      expect(
        await Promise.race([
          child.exited.then(() => "exited"),
          Bun.sleep(50).then(() => "running"),
        ]),
      ).toBe("running");

      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      child.kill("SIGKILL");
    }
  });
});

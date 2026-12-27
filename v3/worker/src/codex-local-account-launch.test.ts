import { expect, test } from "bun:test";
import { launchProviderGovernedCodex } from "./codex-local-account-launch.ts";
import { pipeTriple, recordingAddon, sealOptions } from "./verified-codex-spawn-helpers.ts";
import { VerifiedProviderGeneration } from "./verified-codex-transport.ts";

test("local launch marks exactly one verified child and releases its generation on dispose", async () => {
  const triple = pipeTriple();
  const { addon, calls } = recordingAddon(() => ({
    handle: triple.handle, stdin: triple.stdinFd, stdout: triple.stdoutFd, stderr: triple.stderrFd,
  }));
  const generation = new VerifiedProviderGeneration();
  const child = launchProviderGovernedCodex({
    addon, generation, providerHome: "/Users/example", ...sealOptions(),
  });
  expect(calls[0]).toMatchObject({ executionProfile: "provider_governed" });
  expect(generation.liveCount()).toBe(1);
  await child.dispose();
  expect(generation.liveCount()).toBe(0);
});

import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { WorkerHarnessAccountProbeRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import { encodeInstalledClaudeCodeSeal, installedClaudeCodeSealSha256 } from "../../shared/ts/installed-claude-code-seal.ts";
import { encodeClaudeCodeAccountProbeFrame, runClaudeCodeAccountProbeFrame } from "./claude-code-account-probe-entrypoint.ts";
import { installedClaudeCodeSealEnvironment, INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX } from "./installed-claude-code-seal.ts";

/**
 * Lane/source agreement for the Claude account status probe.
 *
 * Each one-shot lane serves exactly one account source, and three independent statements of that
 * source must agree before any probe runs: the lane the supervisor launched, the selector in the
 * lane's Worker environment, and the selector the request names. Any disagreement refuses rather
 * than picking a side, so a probe result can never be attributed to the wrong account.
 */
const identity = {
  cdhash: Uint8Array.from(Buffer.from(INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX, "hex")),
  device: 1n, inode: 2n, size: 3n, modificationSeconds: 4n, modificationNanoseconds: 5n,
};
const sealSha256 = installedClaudeCodeSealSha256(encodeInstalledClaudeCodeSeal({
  cdHash: identity.cdhash, device: identity.device, inode: identity.inode, size: identity.size,
  modificationTimeSeconds: identity.modificationSeconds,
  modificationTimeNanoseconds: identity.modificationNanoseconds,
}));

function environment(stateRef: string): Record<string, string> {
  return {
    ...installedClaudeCodeSealEnvironment(identity), SPACES_WORKER_GENERATION: "9",
    SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: stateRef,
    SPACES_CLAUDE_CODE_PROVIDER_HOME: "/private/claude",
    SPACES_CLAUDE_CODE_PROVIDER_TMPDIR: "/private/claude/tmp",
  };
}

function frame(providerStateRef: string): Uint8Array {
  return encodeClaudeCodeAccountProbeFrame(toBinary(
    WorkerHarnessAccountProbeRequestSchema,
    create(WorkerHarnessAccountProbeRequestSchema, {
      generation: 9n, harnessRef: CLAUDE_CODE_HARNESS_REF, providerStateRef, sealSha256,
    }),
  ));
}

test("the local lane probes the local source and reports the exact source it used", async () => {
  let received: unknown;
  await runClaudeCodeAccountProbeFrame(frame(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF), {
    environment: environment(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF),
    admittedPurposes: ["local-user"],
    probe: async (options) => { received = options; return { accountPresent: true }; },
  });
  // The Spaces-owned provider home is still what the spawn receives. The account itself is read
  // from the effective-uid record inside the native launch, never from this path.
  expect(received).toMatchObject({ providerHome: "/private/claude", purpose: "local-user" });
});

test("the managed lane keeps its exact prior meaning", async () => {
  let received: unknown;
  await runClaudeCodeAccountProbeFrame(frame(CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF), {
    environment: environment(CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF),
    probe: async (options) => { received = options; return { accountPresent: true }; },
  });
  expect(received).toMatchObject({ providerHome: "/private/claude", purpose: "managed" });
});

test("neither lane serves the other's source", async () => {
  const cases = [
    { lane: ["managed"] as const, ref: CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF },
    { lane: ["local-user"] as const, ref: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF },
  ];
  for (const { lane, ref } of cases) {
    await expect(runClaudeCodeAccountProbeFrame(frame(ref), {
      environment: environment(ref), admittedPurposes: lane,
      probe: async () => { throw new Error("must not probe"); },
    })).rejects.toThrow("CLAUDE_ACCOUNT_PROBE_FRAME_INVALID");
  }
});

test("a lane environment that disagrees with the request selector refuses", async () => {
  const disagreements = [
    { request: CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF, lane: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF },
    { request: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF, lane: CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF },
  ];
  for (const { request, lane } of disagreements) {
    await expect(runClaudeCodeAccountProbeFrame(frame(request), {
      environment: environment(lane), admittedPurposes: ["managed", "local-user"],
      probe: async () => { throw new Error("must not probe"); },
    })).rejects.toThrow("CLAUDE_ACCOUNT_PROBE_FRAME_INVALID");
  }
});

test("an unrecognized or near-miss selector reaches no account at all", async () => {
  const refused = [
    "spaces.provider-state.codex.local-user.v1",
    "spaces.provider-state.claude-code.local-user.v2",
    "spaces.provider-state.claude-code.local-user.v1 ",
    "SPACES.PROVIDER-STATE.CLAUDE-CODE.LOCAL-USER.V1",
    "/Users/example/.claude",
    "",
  ];
  for (const ref of refused) {
    await expect(runClaudeCodeAccountProbeFrame(frame(ref), {
      environment: environment(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF),
      admittedPurposes: ["managed", "local-user"],
      probe: async () => { throw new Error("must not probe"); },
    })).rejects.toThrow("CLAUDE_ACCOUNT_PROBE_FRAME_INVALID");
  }
});

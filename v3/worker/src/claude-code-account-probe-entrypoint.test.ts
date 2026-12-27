import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import {
  WorkerHarnessAccountProbeRequestSchema,
  WorkerHarnessAccountProbeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { installedClaudeCodeSealEnvironment, INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX } from "./installed-claude-code-seal.ts";
import { decodeClaudeCodeAccountProbeFrame, encodeClaudeCodeAccountProbeFrame, runClaudeCodeAccountProbeFrame } from "./claude-code-account-probe-entrypoint.ts";
import { encodeInstalledClaudeCodeSeal, installedClaudeCodeSealSha256 } from "../../shared/ts/installed-claude-code-seal.ts";

const identity = { cdhash: Uint8Array.from(Buffer.from(INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX, "hex")), device: 1n, inode: 2n,
  size: 3n, modificationSeconds: 4n, modificationNanoseconds: 5n };
const environment = {
  ...installedClaudeCodeSealEnvironment(identity), SPACES_WORKER_GENERATION: "9",
  SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  SPACES_CLAUDE_CODE_PROVIDER_HOME: "/private/claude", SPACES_CLAUDE_CODE_PROVIDER_TMPDIR: "/private/tmp",
};

function request(): Uint8Array {
  return toBinary(WorkerHarnessAccountProbeRequestSchema, create(WorkerHarnessAccountProbeRequestSchema, {
    generation: 9n, harnessRef: CLAUDE_CODE_HARNESS_REF, providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
    sealSha256: installedClaudeCodeSealSha256(encodeInstalledClaudeCodeSeal({ cdHash: identity.cdhash,
      device: identity.device, inode: identity.inode, size: identity.size,
      modificationTimeSeconds: identity.modificationSeconds, modificationTimeNanoseconds: identity.modificationNanoseconds })),
  }));
}

test("operation 29 probes only after generation, fixed profile, and seal validation", async () => {
  let received: unknown;
  const response = await runClaudeCodeAccountProbeFrame(encodeClaudeCodeAccountProbeFrame(request()), {
    environment, probe: async options => { received = options; return { accountPresent: true }; },
  });
  expect(received).toMatchObject({ providerHome: "/private/claude", identity });
  const body = decodeClaudeCodeAccountProbeFrame(response);
  expect(body).toEqual(toBinary(WorkerHarnessAccountProbeResponseSchema,
    create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: true })));
});

test("rejects stale generation, wrong provider state, and seal drift before probe", async () => {
  const cases = [
    { ...environment, SPACES_WORKER_GENERATION: "8" },
    { ...environment, SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: "spaces.provider-state.other.v1" },
    { ...environment, SPACES_CLAUDE_CODE_SEALED_INODE: "99" },
  ];
  for (const env of cases) {
    await expect(runClaudeCodeAccountProbeFrame(encodeClaudeCodeAccountProbeFrame(request()), {
      environment: env, probe: async () => { throw new Error("must not probe"); },
    })).rejects.toThrow("CLAUDE_ACCOUNT_PROBE_FRAME_INVALID");
  }
});

test("rejects non-operation-29 and noncanonical/trailing frames", async () => {
  const frame = encodeClaudeCodeAccountProbeFrame(request());
  frame[1] = 28;
  expect(() => decodeClaudeCodeAccountProbeFrame(frame)).toThrow();
  const trailing = new Uint8Array([...encodeClaudeCodeAccountProbeFrame(request()), 0]);
  await expect(runClaudeCodeAccountProbeFrame(trailing, { environment })).rejects.toThrow();
});

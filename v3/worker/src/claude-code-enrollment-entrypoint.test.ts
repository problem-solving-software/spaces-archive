import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { ClaudeCodeEnrollmentRuntime, claudeEnrollmentFrame } from "./claude-code-enrollment-entrypoint.ts";
import { ClaudeCodeEnrollmentSession } from "./claude-code-enrollment-session.ts";
import { installedClaudeCodeSealEnvironment, INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX } from "./installed-claude-code-seal.ts";
import { encodeInstalledClaudeCodeSeal, installedClaudeCodeSealSha256 } from "../../shared/ts/installed-claude-code-seal.ts";
import { WorkerHarnessAuthenticationStartRequestSchema as Start, WorkerHarnessAuthenticationStartResponseSchema as Started,
  WorkerHarnessAuthenticationStatusRequestSchema as Poll, WorkerHarnessAuthenticationStatusResponseSchema as Polled,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
const identity = { cdhash: Buffer.from(INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX, "hex"),
  device: 1n, inode: 2n, size: 3n, modificationSeconds: 4n, modificationNanoseconds: 5n };
const environment = { ...installedClaudeCodeSealEnvironment(identity), SPACES_WORKER_GENERATION: "9",
  SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: "spaces.provider-state.claude-code.default.v1",
  SPACES_CLAUDE_CODE_PROVIDER_HOME: "/private/claude", SPACES_CLAUDE_CODE_PROVIDER_TMPDIR: "/private/claude/tmp" };
const start = () => create(Start, { generation: 9n, harnessRef: "anthropic.claude-code",
  providerStateRef: environment.SPACES_CLAUDE_CODE_PROVIDER_STATE_REF, modeRef: "auth.host_login",
  sealSha256: installedClaudeCodeSealSha256(encodeInstalledClaudeCodeSeal({ cdHash: identity.cdhash,
    device: identity.device, inode: identity.inode, size: identity.size,
    modificationTimeSeconds: identity.modificationSeconds, modificationTimeNanoseconds: identity.modificationNanoseconds })) });
function runtime() { return new ClaudeCodeEnrollmentRuntime({ environment,
  createSession: () => new ClaudeCodeEnrollmentSession({ probe: async () => ({ accountPresent: true }),
    spawn: async () => { throw Error("must not spawn"); } }) }); }
test("operation28 already-present result stays owned until shared operation24 terminal poll", async () => {
  const worker = runtime();
  const started = fromBinary(Started, (await worker.exchange(claudeEnrollmentFrame(28, toBinary(Start, start())))).slice(6));
  expect(started.state).toBe(2); expect(started.authorizationUrl).toBeUndefined(); expect(worker.terminal).toBe(false);
  const poll = toBinary(Poll, create(Poll, { generation: 9n, authenticationRef: started.authenticationRef }));
  const status = fromBinary(Polled, (await worker.exchange(claudeEnrollmentFrame(24, poll))).slice(6));
  expect(status).toMatchObject({ state: 4, reaped: true, accountPresent: true });
  expect(worker.terminal).toBe(true);
});
test("rejects mismatched provider, seal, mode, generation and noncanonical bytes before session creation", async () => {
  for (const patch of [{ harnessRef: "openai.codex-app-server" }, { generation: 8n },
    { modeRef: "api_key" }, { sealSha256: new Uint8Array(32) }]) {
    await expect(runtime().exchange(claudeEnrollmentFrame(28, toBinary(Start, { ...start(), ...patch })))).rejects.toThrow();
  }
  const bytes = toBinary(Start, start());
  await expect(runtime().exchange(claudeEnrollmentFrame(28, new Uint8Array([...bytes, 8, 9])))).rejects.toThrow();
  const wrongOp = claudeEnrollmentFrame(28, bytes); wrongOp[1] = 20;
  await expect(runtime().exchange(wrongOp)).rejects.toThrow();
});
test("terminal acknowledgement and stale control remain native-supervisor responsibilities", async () => {
  const worker = runtime();
  const started = fromBinary(Started, (await worker.exchange(claudeEnrollmentFrame(28, toBinary(Start, start())))).slice(6));
  for (const patch of [{ generation: 8n }, { authenticationRef: "wrong" }, { acknowledgeTerminal: true }]) {
    const poll = toBinary(Poll, create(Poll, { generation: 9n, authenticationRef: started.authenticationRef, ...patch }));
    await expect(worker.exchange(claudeEnrollmentFrame(24, poll))).rejects.toThrow();
  }
  expect(worker.terminal).toBe(false);
});

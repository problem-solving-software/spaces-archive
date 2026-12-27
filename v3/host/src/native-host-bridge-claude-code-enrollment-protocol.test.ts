import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import {
  WorkerHarnessAuthenticationStartRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  decodeClaudeCodeAccountProbeRequestBody,
  decodeClaudeCodeEnrollmentStartRequestBody,
  encodeClaudeCodeAccountProbeRequestBody,
  encodeClaudeCodeEnrollmentStartRequestBody,
} from "./native-host-bridge-claude-code-enrollment-protocol.ts";

const seal = new Uint8Array(32).fill(7);
const request = { generation: 9n, sealSha256: seal };
const managedRef = "spaces.provider-state.claude-code.default.v1";
const localRef = "spaces.provider-state.claude-code.local-user.v1";

describe("Claude Code enrollment bridge request codecs", () => {
  test("round-trips fixed start and probe identities", () => {
    const start = encodeClaudeCodeEnrollmentStartRequestBody(request);
    const probe = encodeClaudeCodeAccountProbeRequestBody(request);
    expect(decodeClaudeCodeEnrollmentStartRequestBody(start)).toEqual(request);
    // An omitted source still means the managed account, preserving every prior caller's meaning.
    expect(decodeClaudeCodeAccountProbeRequestBody(probe))
      .toEqual({ ...request, providerStateRef: managedRef });
  });

  test("carries either admitted account source exactly, and refuses any other", () => {
    for (const providerStateRef of [managedRef, localRef]) {
      const body = encodeClaudeCodeAccountProbeRequestBody({ ...request, providerStateRef });
      expect(decodeClaudeCodeAccountProbeRequestBody(body))
        .toEqual({ ...request, providerStateRef });
    }
    // The two sources produce different bytes: a local probe cannot be replayed as a managed one.
    expect(encodeClaudeCodeAccountProbeRequestBody({ ...request, providerStateRef: localRef }))
      .not.toEqual(encodeClaudeCodeAccountProbeRequestBody({ ...request, providerStateRef: managedRef }));
    for (const providerStateRef of ["spaces.provider-state.codex.local-user.v1",
      "spaces.provider-state.claude-code.local-user.v2", "", " " + localRef]) {
      expect(() => encodeClaudeCodeAccountProbeRequestBody({ ...request, providerStateRef })).toThrow();
    }
    // Login remains bound to the managed selector alone; it has no source parameter to widen.
    expect(decodeClaudeCodeEnrollmentStartRequestBody(
      encodeClaudeCodeEnrollmentStartRequestBody(request))).toEqual(request);
  });

  test("rejects zero generation, overflow generation, and non-32-byte seals", () => {
    expect(() => encodeClaudeCodeEnrollmentStartRequestBody({ generation: 0n, sealSha256: seal })).toThrow();
    expect(() => encodeClaudeCodeAccountProbeRequestBody({ generation: 0x1_0000_0000_0000_0000n, sealSha256: seal })).toThrow();
    expect(() => encodeClaudeCodeEnrollmentStartRequestBody({ generation: 1n, sealSha256: new Uint8Array(31) })).toThrow();
  });

  test("rejects wrong provider identities and unknown fields", () => {
    const wrong = create(WorkerHarnessAuthenticationStartRequestSchema, {
      generation: 9n, harnessRef: "openai.codex-app-server",
      providerStateRef: "spaces.provider-state.codex.default.v1",
      modeRef: "auth.host_login", sealSha256: seal,
    });
    expect(() => decodeClaudeCodeEnrollmentStartRequestBody(
      toBinary(WorkerHarnessAuthenticationStartRequestSchema, wrong),
    )).toThrow();
    const unknown = new Uint8Array([
      ...encodeClaudeCodeAccountProbeRequestBody(request), 0x28, 0x01,
    ]);
    expect(() => decodeClaudeCodeAccountProbeRequestBody(unknown)).toThrow();
  });

  test("rejects an oversized body before protobuf decoding", () => {
    expect(() => decodeClaudeCodeAccountProbeRequestBody(new Uint8Array(1024 * 1024 + 1))).toThrow();
  });
});

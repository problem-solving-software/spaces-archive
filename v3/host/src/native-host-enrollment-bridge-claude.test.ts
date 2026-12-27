import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import {
  WorkerHarnessAccountProbeResponseSchema,
  WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationStartState,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  NativeHostBridgeOperation,
} from "./native-host-bridge-protocol.ts";
import {
  NativeHostEnrollmentBridge,
  type NativeClaudeCodeAccountProbeRequest,
  type NativeClaudeCodeEnrollmentStartRequest,
} from "./native-host-enrollment-bridge.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";

const seal = new Uint8Array(32).fill(7);
const waitingURL = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback&state=test";
const beginRequest: NativeClaudeCodeEnrollmentStartRequest = {
  generation: 7,
  harnessRef: CLAUDE_CODE_HARNESS_REF,
  providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  modeRef: "auth.host_login",
  sealSha256: seal,
};
const probeRequest: NativeClaudeCodeAccountProbeRequest = {
  generation: 8,
  harnessRef: CLAUDE_CODE_HARNESS_REF,
  providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  sealSha256: seal,
};

describe("native Host Claude enrollment bridge", () => {
  test("routes Claude Begin28 and probe29 over the main lane", async () => {
    const calls: Array<{ lane: string; operation: NativeHostBridgeOperation }> = [];
    const bridge = new NativeHostEnrollmentBridge({
      requestAsync(operation) {
        calls.push({ lane: "main", operation });
        if (operation === NativeHostBridgeOperation.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT) {
          return Promise.resolve(toBinary(
            WorkerHarnessAuthenticationStartResponseSchema,
            create(WorkerHarnessAuthenticationStartResponseSchema, {
              authenticationRef: "claude-auth-7",
              authorizationUrl: waitingURL,
              expiresAt: { seconds: 100n, nanos: 0 },
              state: WorkerHarnessAuthenticationStartState.WAITING_FOR_USER,
            }),
          ));
        }
        return Promise.resolve(toBinary(
          WorkerHarnessAccountProbeResponseSchema,
          create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: true }),
        ));
      },
      controlRequest() {
        throw new Error("unexpected control lane");
      },
    });

    await expect(bridge.begin(beginRequest)).resolves.toMatchObject({
      state: "WAITING_FOR_USER",
      authorizationUrl: waitingURL,
    });
    await expect(bridge.probeAccount(probeRequest)).resolves.toEqual({
      accountPresent: true,
    });
    expect(calls).toEqual([
      { lane: "main", operation: NativeHostBridgeOperation.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT },
      { lane: "main", operation: NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT },
    ]);
  });

  test("rejects Claude tuple violations before transport", async () => {
    let calls = 0;
    const bridge = new NativeHostEnrollmentBridge({
      requestAsync() {
        calls++;
        return Promise.resolve(new Uint8Array());
      },
      controlRequest() {
        calls++;
        return Promise.resolve(new Uint8Array());
      },
    });

    await expect(bridge.begin({ ...beginRequest, generation: 0 })).rejects.toThrow();
    await expect(bridge.probeAccount({ ...probeRequest, sealSha256: new Uint8Array(31) })).rejects.toThrow();
    await expect(bridge.begin({ ...beginRequest, providerStateRef: "wrong" } as never)).rejects.toThrow();
    await expect(bridge.probeAccount({ ...probeRequest, harnessRef: "openai.codex-app-server" } as never)).rejects.toThrow();
    await expect(bridge.begin({ generation: 7, sealSha256: seal } as never)).rejects.toThrow();
    expect(calls).toBe(0);
  });

  test("rejects a Claude response with the wrong authorization URL", async () => {
    const bridge = new NativeHostEnrollmentBridge({
      requestAsync: () => Promise.resolve(toBinary(
        WorkerHarnessAuthenticationStartResponseSchema,
        create(WorkerHarnessAuthenticationStartResponseSchema, {
          authenticationRef: "claude-auth-7",
          authorizationUrl: "https://auth.openai.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
          expiresAt: { seconds: 100n, nanos: 0 },
          state: WorkerHarnessAuthenticationStartState.WAITING_FOR_USER,
        }),
      )),
      controlRequest: () => Promise.resolve(new Uint8Array()),
    });

    await expect(bridge.begin(beginRequest)).rejects.toThrow();
  });
});

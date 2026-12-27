import { describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  LocalHarnessAuthenticationPresenceConsumeResponseSchema,
  WorkerHarnessAuthenticationStatusResponseSchema,
  WorkerHarnessAuthenticationStatusState,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  CODEX_HARNESS_REF,
  CODEX_PROFILE_REF,
} from "../../shared/ts/codex-enrollment-state.ts";
import {
  NativeHostBridgeOperation,
} from "./native-host-bridge-protocol.ts";
import { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";

describe("native Host enrollment bridge", () => {
  test("routes operation 20/22/23 on the main lane and 21/24 on control", async () => {
    const calls: Array<{ lane: string; operation: NativeHostBridgeOperation }> = [];
    const bridge = new NativeHostEnrollmentBridge({
      requestAsync(operation) {
        calls.push({ lane: "main", operation });
        return Promise.resolve(new Uint8Array());
      },
      controlRequest(operation) {
        calls.push({ lane: "control", operation });
        return Promise.resolve(new Uint8Array());
      },
    });

    await bridge.probeAccount({
      generation: 1,
      harnessRef: CODEX_HARNESS_REF,
      providerStateRef: CODEX_PROFILE_REF,
      sealSha256: new Uint8Array(32),
    });
    await expect(bridge.cancel({ generation: 1 })).rejects.toThrow();
    await expect(bridge.poll({
      generation: 1,
      authenticationRef: "auth-ref",
      acknowledgeTerminal: false,
    })).rejects.toThrow();
    await expect(bridge.consumePresence({
      hostUid: "host_0198f100000070008000000000000001",
      principalUid: "pri_0198f100000070008000000000000002",
      sessionUid: "ses_0198f100000070008000000000000003",
      requestSha256: new Uint8Array(32),
    })).rejects.toThrow();
    expect(calls).toEqual([
      { lane: "main", operation: NativeHostBridgeOperation.WORKER_PROBE_CODEX_ACCOUNT },
      { lane: "control", operation: NativeHostBridgeOperation.WORKER_CANCEL_CODEX_ENROLLMENT },
      { lane: "control", operation: NativeHostBridgeOperation.WORKER_POLL_HARNESS_AUTHENTICATION },
      { lane: "main", operation: NativeHostBridgeOperation.CONSUME_LOCAL_HARNESS_AUTHENTICATION_PRESENCE },
    ]);
  });

  test("rejects an unreaped FAILED terminal so it cannot be committed or acknowledged", async () => {
    const bridge = new NativeHostEnrollmentBridge({
      requestAsync: () => Promise.resolve(new Uint8Array()),
      controlRequest: () => Promise.resolve(toBinary(
        WorkerHarnessAuthenticationStatusResponseSchema,
        create(WorkerHarnessAuthenticationStatusResponseSchema, {
          generation: 7n,
          authenticationRef: "auth-ref",
          state: WorkerHarnessAuthenticationStatusState.FAILED,
          failureReasonRef: "provider_login_failed",
          reaped: false,
        }),
      )),
    });

    await expect(bridge.poll({
      generation: 7,
      authenticationRef: "auth-ref",
      acknowledgeTerminal: false,
    })).rejects.toThrow("invalid failed enrollment response");
  });

  test("accepts exactly 30 seconds of presence and rejects longer lifetimes", async () => {
    let lifetimeMilliseconds = 30_000;
    const bridge = new NativeHostEnrollmentBridge({
      requestAsync: () => Promise.resolve(toBinary(
        LocalHarnessAuthenticationPresenceConsumeResponseSchema,
        create(LocalHarnessAuthenticationPresenceConsumeResponseSchema, {
          challengeNonce: new Uint8Array(32),
          issuedAt: { seconds: 1_000n, nanos: 0 },
          expiresAt: {
            seconds: 1_000n + BigInt(Math.floor(lifetimeMilliseconds / 1_000)),
            nanos: (lifetimeMilliseconds % 1_000) * 1_000_000,
          },
          authorizationMethodRef: "local_authentication.device_owner/1",
          uiPeerSha256: new Uint8Array(32),
        }),
      )),
      controlRequest: () => Promise.resolve(new Uint8Array()),
    });

    await expect(bridge.consumePresence({
      hostUid: "host_0198f100000070008000000000000001",
      principalUid: "pri_0198f100000070008000000000000002",
      sessionUid: "ses_0198f100000070008000000000000003",
      requestSha256: new Uint8Array(32),
    })).resolves.toBeDefined();

    lifetimeMilliseconds = 30_001;
    await expect(bridge.consumePresence({
      hostUid: "host_0198f100000070008000000000000001",
      principalUid: "pri_0198f100000070008000000000000002",
      sessionUid: "ses_0198f100000070008000000000000003",
      requestSha256: new Uint8Array(32),
    })).rejects.toThrow("invalid presence response");
  });
});

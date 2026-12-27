import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import {
  decodeEnrollmentInnerFrame,
  encodeEnrollmentInnerFrame,
  CodexEnrollmentRuntime,
} from "./codex-enrollment-entrypoint.ts";
import {
  WorkerHarnessAuthenticationStartRequestSchema,
  WorkerHarnessAuthenticationStatusRequestSchema,
  WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationStatusResponseSchema,
  WorkerHarnessAuthenticationStatusState,
  WorkerHarnessAccountProbeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

describe("closed enrollment runtime envelope", () => {
  test("uses exactly u16 operation, u32 length, and canonical generated body", () => {
    const body = toBinary(WorkerHarnessAuthenticationStartRequestSchema, create(
      WorkerHarnessAuthenticationStartRequestSchema, {
        generation: 7n, harnessRef: "openai.codex-app-server",
        providerStateRef: "spaces.provider-state.codex.default.v1",
        modeRef: "auth.host_login", sealSha256: new Uint8Array(32).fill(9),
      },
    ));
    const encoded = encodeEnrollmentInnerFrame(20, body);
    expect([...encoded.slice(0, 6)]).toEqual([0, 20, 0, 0, 0, body.byteLength]);
    expect(decodeEnrollmentInnerFrame(encoded, "request")).toEqual({ operation: 20, body });
  });

  test("rejects unknown, wrong-direction, malformed, noncanonical, oversize and trailing", () => {
    const status = toBinary(WorkerHarnessAuthenticationStatusRequestSchema, create(
      WorkerHarnessAuthenticationStatusRequestSchema,
      { generation: 7n, authenticationRef: "auth-ref", acknowledgeTerminal: false },
    ));
    expect(() => decodeEnrollmentInnerFrame(encodeEnrollmentInnerFrame(19, status), "request")).toThrow();
    expect(() => decodeEnrollmentInnerFrame(encodeEnrollmentInnerFrame(24, status), "response")).toThrow();
    expect(() => decodeEnrollmentInnerFrame(new Uint8Array([0, 24, 0, 0, 0, 2, 8, 0]), "request")).toThrow();
    expect(() => decodeEnrollmentInnerFrame(new Uint8Array([0, 24, 0, 0, 0, 1, 8, 7, 0]), "request")).toThrow();
    expect(() => encodeEnrollmentInnerFrame(24, new Uint8Array(1_048_577))).toThrow();
  });

  test("accepts account-present probe response without optional display name", () => {
    const body = toBinary(WorkerHarnessAccountProbeResponseSchema, create(
      WorkerHarnessAccountProbeResponseSchema, { accountPresent: true },
    ));
    expect(decodeEnrollmentInnerFrame(encodeEnrollmentInnerFrame(22, body), "response"))
      .toEqual({ operation: 22, body });
  });

  test("retains correlated generation/ref through terminal polling", async () => {
    const runtime = new CodexEnrollmentRuntime(() => ({
      async request(method) {
        expect(method).toBe("account/read");
        return { account: { type: "chatgpt", email: "person@example.com", planType: "plus" }, requiresOpenaiAuth: true };
      },
      subscribe() { return () => {}; }, onEof() { return () => {}; },
      async shutdown() { return { reaped: true }; },
    }));
    const startBody = toBinary(WorkerHarnessAuthenticationStartRequestSchema, create(
      WorkerHarnessAuthenticationStartRequestSchema, {
        generation: 9n, harnessRef: "openai.codex-app-server",
        providerStateRef: "spaces.provider-state.codex.default.v1",
        modeRef: "auth.host_login", sealSha256: new Uint8Array(32).fill(4),
      },
    ));
    const startedFrame = decodeEnrollmentInnerFrame(
      await runtime.exchange(encodeEnrollmentInnerFrame(20, startBody)), "response",
    );
    const started = fromBinary(WorkerHarnessAuthenticationStartResponseSchema, startedFrame.body);
    const pollBody = toBinary(WorkerHarnessAuthenticationStatusRequestSchema, create(
      WorkerHarnessAuthenticationStatusRequestSchema, {
        generation: 9n, authenticationRef: started.authenticationRef,
      },
    ));
    const polledFrame = decodeEnrollmentInnerFrame(
      await runtime.exchange(encodeEnrollmentInnerFrame(24, pollBody)), "response",
    );
    const polled = fromBinary(WorkerHarnessAuthenticationStatusResponseSchema, polledFrame.body);
    expect(polled.state).toBe(WorkerHarnessAuthenticationStatusState.COMPLETED);
    expect(polled.reaped).toBe(true);
    expect(polled.accountDisplayName).toBe("person@example.com");
  });

  test("protocol failures exit instead of becoming a closed operation-24 FAILED body", async () => {
    let notification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = new CodexEnrollmentRuntime(() => ({
      async request(method) {
        return method === "account/read"
          ? { account: null, requiresOpenaiAuth: true }
          : { type: "chatgpt", loginId: "provider-private", authUrl: "https://chatgpt.com/login" };
      },
      subscribe(listener) { notification = listener; return () => {}; },
      onEof() { return () => {}; },
      async shutdown() { return { reaped: true }; },
    }));
    const startBody = toBinary(WorkerHarnessAuthenticationStartRequestSchema, create(
      WorkerHarnessAuthenticationStartRequestSchema, {
        generation: 10n, harnessRef: "openai.codex-app-server",
        providerStateRef: "spaces.provider-state.codex.default.v1",
        modeRef: "auth.host_login", sealSha256: new Uint8Array(32).fill(4),
      },
    ));
    const started = fromBinary(WorkerHarnessAuthenticationStartResponseSchema,
      decodeEnrollmentInnerFrame(await runtime.exchange(encodeEnrollmentInnerFrame(20, startBody)), "response").body);
    notification?.({ method: "malformed", params: null });
    await Bun.sleep(0);
    const pollBody = toBinary(WorkerHarnessAuthenticationStatusRequestSchema, create(
      WorkerHarnessAuthenticationStatusRequestSchema,
      { generation: 10n, authenticationRef: started.authenticationRef },
    ));
    await expect(runtime.exchange(encodeEnrollmentInnerFrame(24, pollBody))).rejects.toThrow();
  });
});

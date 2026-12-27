import { expect, spyOn, test } from "bun:test";
import { HostListenerBindError, hostListenerBindError } from "./host-listener-bind-error.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { productionStartupFailureExitCode } from "./native-runtime-startup-failure.ts";
import { serveSpacesWebSocket } from "./bun-websocket-server.ts";

test("classifies bind errno safely and preserves the original cause", () => {
  const cause = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const error = hostListenerBindError(cause);
  expect(error).toBeInstanceOf(HostListenerBindError);
  expect(error.reason).toBe("EACCES");
  expect(error.cause).toBe(cause);
  let getterCalls = 0;
  expect(hostListenerBindError({ get code() { getterCalls += 1; return "EACCES"; } }).reason).toBe("unknown");
  expect(getterCalls).toBe(0);
  expect(hostListenerBindError(Object.create({ code: "EPERM" })).reason).toBe("unknown");
  expect(hostListenerBindError(new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("revoked"); } })).reason).toBe("unknown");
  expect(hostListenerBindError({ code: "EADDRINUSE" }).reason).toBe("EADDRINUSE");
  expect(hostListenerBindError({ reason: "EACCES" }).reason).toBe("unknown");
});

test("maps only typed conversation-start bind failures", () => {
  expect(productionStartupFailureExitCode(new HostListenerBindError("unknown"), "conversation-start")).toBe(128);
  expect(productionStartupFailureExitCode(new HostListenerBindError("EACCES"), "conversation-start")).toBe(129);
  expect(productionStartupFailureExitCode(new HostListenerBindError("EPERM"), "conversation-start")).toBe(130);
  expect(productionStartupFailureExitCode(new HostListenerBindError("EADDRINUSE"), "conversation-start")).toBe(131);
  expect(productionStartupFailureExitCode(new HostListenerBindError("EACCES"), "endpoint-publish")).toBe(126);
  expect(productionStartupFailureExitCode(new NativeHostBridgeError("protocol"), "conversation-start")).toBe(86);
  expect(productionStartupFailureExitCode(Object.assign(new Error("x"), { reason: "EACCES" }), "conversation-start")).toBe(125);
});

test("wraps Bun.serve bind errors and restores the spy", () => {
  const original = Bun.serve;
  const cause = Object.assign(new Error("denied"), { code: "EPERM" });
  let received: { hostname?: string; port?: number } | undefined;
  const spy = spyOn(Bun, "serve").mockImplementation((configuration) => {
    received = configuration as { hostname?: string; port?: number };
    throw cause;
  });
  try {
    let caught: unknown;
    try {
      serveSpacesWebSocket({ router: {} as never, frameUid: () => "frm", port: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HostListenerBindError);
    expect((caught as HostListenerBindError).cause).toBe(cause);
    expect(received).toMatchObject({ hostname: "127.0.0.1", port: 0 });
  } finally {
    spy.mockRestore();
  }
  expect(Bun.serve).toBe(original);
});

test("does not wrap configuration validation failures", () => {
  const spy = spyOn(Bun, "serve");
  try {
    expect(() => serveSpacesWebSocket({ router: {} as never, frameUid: () => "frm", hardMaxPayloadBytes: 0 }))
      .toThrow(TypeError);
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

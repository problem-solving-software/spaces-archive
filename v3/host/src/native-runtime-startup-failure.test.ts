import { expect, test } from "bun:test";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import {
  nativeBridgeFailureExitCode,
  productionStartupFailureExitCode,
} from "./native-runtime-startup-failure.ts";

test("maps every production startup stage to its fixed exit code", () => {
  for (const [stage, code] of Object.entries({
    "identity-bootstrap": 120, "codex-activation": 121, "workspace-prepare": 122,
    "hosted-identity-read": 123, "conversation-compose": 124,
    "conversation-start": 125, "endpoint-publish": 126, "ready-send": 127,
  })) expect(productionStartupFailureExitCode(new Error("arbitrary path"), stage)).toBe(code);
});

test("maps bridge kinds and rejects forged or prototype values", () => {
  for (const [kind, code] of Object.entries({
    "native-addon": 81, unavailable: 82, "provider-failure": 83, invalid: 84,
    "not-found": 85, protocol: 86, closed: 87, malformed: 88,
  })) expect(nativeBridgeFailureExitCode(new NativeHostBridgeError(kind as never))).toBe(code);
  const forged = Object.create(NativeHostBridgeError.prototype) as NativeHostBridgeError;
  Object.defineProperty(forged, "kind", { value: "constructor" });
  expect(nativeBridgeFailureExitCode(forged)).toBe(89);
  expect(productionStartupFailureExitCode(new Error("ignored"), "constructor")).toBe(70);
  expect(productionStartupFailureExitCode(new Error("ignored"), "unknown-stage")).toBe(70);
  expect(productionStartupFailureExitCode(new NativeHostBridgeError("closed"), "ready-send")).toBe(87);
  expect(productionStartupFailureExitCode(new Error("constructor"), "toString")).toBe(70);
  expect(productionStartupFailureExitCode(new Error("__proto__"), "__proto__")).toBe(70);
});

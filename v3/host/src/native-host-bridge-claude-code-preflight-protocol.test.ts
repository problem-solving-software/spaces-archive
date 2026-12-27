import { describe, expect, test } from "bun:test";
import {
  decodeNativeHostClaudeCodePreflightEvidenceBody,
  encodeNativeHostClaudeCodePreflightEvidenceBody,
} from "./native-host-bridge-claude-code-preflight-protocol.ts";
import { NativeHostBridgeClient } from "./native-host-bridge-client.ts";
import {
  decodeNativeHostBridgeFrame,
  encodeNativeHostBridgeFrame,
  NativeHostBridgeError,
  NativeHostBridgeKind,
  NativeHostBridgeOperation,
  NativeHostBridgeStatus,
} from "./native-host-bridge-protocol.ts";

const evidence = {
  canonicalExecutablePath: "/opt/homebrew/Caskroom/claude-code/2.1.236/claude",
  signingIdentifier: "com.anthropic.claude-code",
  teamIdentifier: "TEAM000001",
  hardenedRuntime: true,
  version: "2.1.236 (Claude Code)",
  cdHash: Uint8Array.from({ length: 20 }, (_, index) => 0x70 + index),
  device: 0x0102_0304_0506_0708n,
  inode: 0x1112_1314_1516_1718n,
  size: 0x2122_2324_2526_2728n,
  modificationTimeSeconds: 0x3132_3334_3536_3738n,
  modificationTimeNanoseconds: 999_999_999,
} as const;

describe("native Host Claude Code preflight protocol", () => {
  test("round trips in operation-27 field order", () => {
    const body = encodeNativeHostClaudeCodePreflightEvidenceBody(evidence);
    expect(decodeNativeHostClaudeCodePreflightEvidenceBody(body)).toEqual(evidence);
    expect(new TextDecoder().decode(body.slice(2, 2 + evidence.canonicalExecutablePath.length)))
      .toBe(evidence.canonicalExecutablePath);
  });

  test("enforces every text, digest, runtime, nanosecond, and trailing-byte bound", () => {
    for (const changed of [
      { ...evidence, canonicalExecutablePath: "x".repeat(1025) },
      { ...evidence, signingIdentifier: "x".repeat(129) },
      { ...evidence, teamIdentifier: "x".repeat(129) },
      { ...evidence, version: "x".repeat(257) },
      { ...evidence, cdHash: new Uint8Array(19) },
      { ...evidence, modificationTimeNanoseconds: 1_000_000_000 },
    ]) expect(() => encodeNativeHostClaudeCodePreflightEvidenceBody(changed)).toThrow();
    const body = encodeNativeHostClaudeCodePreflightEvidenceBody(evidence);
    const runtimeOffset = 2 + evidence.canonicalExecutablePath.length
      + 2 + evidence.signingIdentifier.length + 2 + evidence.teamIdentifier.length;
    const invalidRuntime = Uint8Array.from(body); invalidRuntime[runtimeOffset] = 2;
    const trailing = new Uint8Array(body.length + 1); trailing.set(body);
    for (const candidate of [body.slice(0, -1), invalidRuntime, trailing]) {
      expect(() => decodeNativeHostClaudeCodePreflightEvidenceBody(candidate)).toThrow();
    }
  });

  test("rejects the exclusive nanosecond upper bound while decoding", () => {
    const body = encodeNativeHostClaudeCodePreflightEvidenceBody(evidence);
    new DataView(body.buffer, body.byteOffset, body.byteLength)
      .setUint32(body.byteLength - 4, 1_000_000_000, false);
    expect(() => decodeNativeHostClaudeCodePreflightEvidenceBody(body)).toThrow();
  });

  test("frame decoding requires a control kind and an empty request body", () => {
    const base = {
      launchNonce: new Uint8Array(16), requestId: 1n,
      operation: NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT,
      status: NativeHostBridgeStatus.OK,
    } as const;
    const wrongKind = encodeNativeHostBridgeFrame({
      ...base, kind: NativeHostBridgeKind.RESPONSE, body: new Uint8Array(),
    });
    wrongKind[10] = NativeHostBridgeKind.READY;
    expect(() => decodeNativeHostBridgeFrame(wrongKind)).toThrow();

    const nonemptyRequest = encodeNativeHostBridgeFrame({
      ...base, kind: NativeHostBridgeKind.RESPONSE, body: Uint8Array.of(1),
    });
    nonemptyRequest[10] = NativeHostBridgeKind.REQUEST;
    expect(() => decodeNativeHostBridgeFrame(nonemptyRequest)).toThrow();
  });

  test("client requests operation 27 and never returns partial evidence", () => {
    const requested: NativeHostBridgeOperation[] = [];
    const client = Object.create(NativeHostBridgeClient.prototype) as NativeHostBridgeClient;
    const body = encodeNativeHostClaudeCodePreflightEvidenceBody(evidence);
    Object.assign(client, {
      request(operation: NativeHostBridgeOperation) { requested.push(operation); return body; },
      decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T) { return decode(value); },
    });
    expect(client.claudeCodePreflight()).toEqual(evidence);
    expect(requested).toEqual([NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT]);
    Object.assign(client, { request: () => body.slice(0, -1) });
    expect(() => client.claudeCodePreflight()).toThrow(NativeHostBridgeError);
  });
});

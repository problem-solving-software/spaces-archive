import { describe, expect, test } from "bun:test";
import {
  decodeNativeHostBridgeFrame,
  decodeNativeHostBridgeHelloBody,
  decodeNativeHostCodexPreflightEvidenceBody,
  decodeNativeHostLocalOwnerBootstrapKeyBody,
  encodeNativeHostBridgeDescriptorBody,
  encodeNativeHostBridgeFrame,
  encodeNativeHostBridgeHelloBody,
  encodeNativeHostCodexPreflightEvidenceBody,
  encodeNativeHostLocalOwnerBootstrapKeyBody,
  encodeNativeHostBridgeSignatureBody,
  encodeNativeHostBridgeTextBody,
  encodeNativeHostWorkerAbsenceBody,
  encodeNativeHostWorkerForceCleanupBody,
  encodeNativeHostWorkerInterruptBody,
  NativeHostBridgeError,
  NativeHostBridgeKind,
  NATIVE_HOST_BRIDGE_MAX_WORKER_BODY,
  NATIVE_HOST_BRIDGE_MAX_CLAUDE_CODE_PAYLOAD,
  NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE,
  NATIVE_HOST_CONTROL_FD,
  NativeHostBridgeOperation,
  NativeHostBridgeSigningAlgorithm,
  NativeHostBridgeRequestSequence,
  NativeHostBridgeStatus,
  nativeHostCodexProfileReady,
  requireNativeHostProviderCleanupBody,
} from "./native-host-bridge.ts";
import { NativeHostBridgeClient } from "./native-host-bridge-client.ts";
import {
  bundlePayload,
  bytes,
  fixture,
  handle,
  hello,
  hex,
  lengthPrefixed,
  lockIdentityBody,
  nonce,
  publicKey,
  signature,
  concat,
} from "./native-host-bridge-test-support.ts";

describe("native Host bridge v1 protocol", () => {
  test("pins the empty Codex preflight request and bounded evidence response", () => {
    const codexFixture = fixture as typeof fixture & {
      readonly codex_preflight_request: string;
      readonly codex_preflight_response: string;
    };
    expect(NativeHostBridgeOperation.CODEX_PREFLIGHT).toBe(19);
    const evidence = {
      canonicalExecutablePath: "/Applications/ChatGPT.app/Contents/Resources/codex",
      signingIdentifier: "codex",
      teamIdentifier: "TEAM000000",
      hardenedRuntime: true,
      version: "codex-cli 0.148.0-alpha.15",
      schemaSha256: Uint8Array.from({ length: 32 }, (_, index) => index),
      v2SchemaSha256: Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index),
      cdHash: Uint8Array.from({ length: 20 }, (_, index) => 0x40 + index),
      device: 0x0102_0304_0506_0708n,
      inode: 0x1112_1314_1516_1718n,
      size: 0x2122_2324_2526_2728n,
      modificationTimeSeconds: 0x3132_3334_3536_3738n,
      modificationTimeNanoseconds: 41_424_344,
    } as const;
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 14n,
      operation: NativeHostBridgeOperation.CODEX_PREFLIGHT,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    }))).toBe(codexFixture.codex_preflight_request);
    const body = encodeNativeHostCodexPreflightEvidenceBody(evidence);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 14n,
      operation: NativeHostBridgeOperation.CODEX_PREFLIGHT,
      status: NativeHostBridgeStatus.OK,
      body,
    }))).toBe(codexFixture.codex_preflight_response);
    expect(decodeNativeHostCodexPreflightEvidenceBody(body)).toEqual(evidence);
  });

  test("client codexPreflight decodes strictly and never partially", () => {
    // The client's only view of operation 19 is the strict decoder. A body that is short, has
    // a trailing byte, or carries an out-of-range nanosecond field must raise rather than
    // yield an object with some fields filled in — a partially-decoded identity is exactly
    // what operation 17 would then bind against.
    const evidence = {
      canonicalExecutablePath: "/Applications/ChatGPT.app/Contents/Resources/codex",
      signingIdentifier: "com.openai.codex",
      teamIdentifier: "TEAM000000",
      hardenedRuntime: true,
      version: "codex-cli 0.148.0-alpha.15",
      schemaSha256: Uint8Array.from({ length: 32 }, (_, index) => index),
      v2SchemaSha256: Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index),
      cdHash: Uint8Array.from({ length: 20 }, (_, index) => 0x40 + index),
      device: 0x0102_0304_0506_0708n,
      inode: 0x1112_1314_1516_1718n,
      size: 0x2122_2324_2526_2728n,
      modificationTimeSeconds: 0x3132_3334_3536_3738n,
      modificationTimeNanoseconds: 41_424_344,
    } as const;
    const body = encodeNativeHostCodexPreflightEvidenceBody(evidence);

    const requested: NativeHostBridgeOperation[] = [];
    const client = Object.create(NativeHostBridgeClient.prototype) as NativeHostBridgeClient;
    Object.assign(client, {
      request(operation: NativeHostBridgeOperation) {
        requested.push(operation);
        return body;
      },
      decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T): T {
        return decode(value);
      },
    });

    expect(client.codexPreflight()).toEqual(evidence);
    // The operation is fixed and takes no argument: nothing about which executable is probed
    // is reachable from the caller.
    expect(requested).toEqual([NativeHostBridgeOperation.CODEX_PREFLIGHT]);

    const truncated = body.slice(0, -1);
    const trailing = new Uint8Array(body.byteLength + 1);
    trailing.set(body);
    for (const candidate of [truncated, trailing, new Uint8Array()]) {
      Object.assign(client, {
        request: () => candidate,
        decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T): T {
          return decode(value);
        },
      });
      expect(() => client.codexPreflight()).toThrow(NativeHostBridgeError);
    }
  });

  test("rejects malformed Codex preflight evidence and non-empty requests", () => {
    for (const kind of [NativeHostBridgeKind.READY, NativeHostBridgeKind.FATAL]) {
      expect(() => encodeNativeHostBridgeFrame({
        kind,
        launchNonce: nonce,
        requestId: 14n,
        operation: NativeHostBridgeOperation.CODEX_PREFLIGHT,
        status: NativeHostBridgeStatus.OK,
        body: new Uint8Array(),
      })).toThrow(NativeHostBridgeError);
    }
    const validRequest = encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 14n,
      operation: NativeHostBridgeOperation.CODEX_PREFLIGHT,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    });
    for (const kind of [NativeHostBridgeKind.READY, NativeHostBridgeKind.FATAL]) {
      const candidate = new Uint8Array(validRequest);
      candidate[10] = kind;
      expect(() => decodeNativeHostBridgeFrame(candidate)).toThrow(NativeHostBridgeError);
    }
    expect(() => encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 14n,
      operation: NativeHostBridgeOperation.CODEX_PREFLIGHT,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array([1]),
    })).toThrow(NativeHostBridgeError);
    const evidence = {
      canonicalExecutablePath: "/Applications/ChatGPT.app/Contents/Resources/codex",
      signingIdentifier: "codex",
      teamIdentifier: "TEAM000000",
      hardenedRuntime: true,
      version: "codex-cli 0.148.0-alpha.15",
      schemaSha256: new Uint8Array(32),
      v2SchemaSha256: new Uint8Array(32),
      cdHash: new Uint8Array(20),
      device: 1n,
      inode: 2n,
      size: 3n,
      modificationTimeSeconds: 4n,
      modificationTimeNanoseconds: 5,
    } as const;
    const body = encodeNativeHostCodexPreflightEvidenceBody(evidence);
    const emptyPath = new Uint8Array(body);
    emptyPath[0] = 0;
    emptyPath[1] = 0;
    expect(() => decodeNativeHostCodexPreflightEvidenceBody(emptyPath))
      .toThrow(NativeHostBridgeError);
    expect(() => encodeNativeHostCodexPreflightEvidenceBody({
      ...evidence,
      canonicalExecutablePath: "x".repeat(1025),
    })).toThrow(NativeHostBridgeError);
    expect(() => encodeNativeHostCodexPreflightEvidenceBody({
      ...evidence,
      version: "v".repeat(257),
    })).toThrow(NativeHostBridgeError);
    for (const mutate of [
      (value: Uint8Array) => { value[2] = 0xff; },
      (value: Uint8Array) => {
        const prefix = 2 + new TextEncoder().encode(evidence.canonicalExecutablePath).length +
          2 + new TextEncoder().encode(evidence.signingIdentifier).length +
          2 + new TextEncoder().encode(evidence.teamIdentifier).length + 1 +
          2 + new TextEncoder().encode(evidence.version).length;
        value[prefix + 1] = 31;
      },
      (value: Uint8Array) => {
        const pathBytes = new TextEncoder().encode(evidence.canonicalExecutablePath);
        const identifierBytes = new TextEncoder().encode(evidence.signingIdentifier);
        const teamBytes = new TextEncoder().encode(evidence.teamIdentifier);
        const versionOffset = 2 + pathBytes.length + 2 + identifierBytes.length +
          2 + teamBytes.length + 1 + 2;
        value[versionOffset - 1] = 2;
      },
      (value: Uint8Array) => {
        const pathBytes = new TextEncoder().encode(evidence.canonicalExecutablePath);
        const identifierBytes = new TextEncoder().encode(evidence.signingIdentifier);
        const teamBytes = new TextEncoder().encode(evidence.teamIdentifier);
        const versionBytes = new TextEncoder().encode(evidence.version);
        const nanosecondsOffset = 2 + pathBytes.length + 2 + identifierBytes.length +
          2 + teamBytes.length + 1 + 2 + versionBytes.length + 2 + 32 + 2 + 32 + 2 +
          20 + 8 + 8 + 8 + 8;
        value[nanosecondsOffset] = 0xff;
        value[nanosecondsOffset + 1] = 0xff;
        value[nanosecondsOffset + 2] = 0xff;
        value[nanosecondsOffset + 3] = 0xff;
      },
    ]) {
      const candidate = new Uint8Array(body);
      mutate(candidate);
      expect(() => decodeNativeHostCodexPreflightEvidenceBody(candidate))
        .toThrow(NativeHostBridgeError);
    }
    expect(() => decodeNativeHostCodexPreflightEvidenceBody(body.slice(0, -1)))
      .toThrow(NativeHostBridgeError);
    const trailing = new Uint8Array(body.byteLength + 1);
    trailing.set(body);
    expect(() => decodeNativeHostCodexPreflightEvidenceBody(trailing))
      .toThrow(NativeHostBridgeError);
  });

  test("reproduces every language-neutral canonical frame", () => {
    expect(fixture.schema_version).toBe(1);
    expect(fixture.test_only).toBe(true);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.HELLO,
      launchNonce: nonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeHelloBody(hello),
    }))).toBe(fixture.hello);
    const absenceBody = encodeNativeHostWorkerAbsenceBody(
      0x0102_0304_0506_0708n,
    );
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 11n,
      operation: NativeHostBridgeOperation.WORKER_PROVE_ABSENCE,
      status: NativeHostBridgeStatus.OK,
      body: absenceBody,
    }))).toBe(fixture.worker_absence_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 11n,
      operation: NativeHostBridgeOperation.WORKER_PROVE_ABSENCE,
      status: NativeHostBridgeStatus.OK,
      body: absenceBody,
    }))).toBe(fixture.worker_absence_response);
    const teardownBody = encodeNativeHostWorkerForceCleanupBody(
      0x0102_0304_0506_0708n,
      Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index),
    );
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 12n,
      operation: NativeHostBridgeOperation.WORKER_RECOVERY_SUCCESSOR_TEARDOWN,
      status: NativeHostBridgeStatus.OK,
      body: teardownBody,
    }))).toBe(fixture.worker_recovery_successor_teardown_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 12n,
      operation: NativeHostBridgeOperation.WORKER_RECOVERY_SUCCESSOR_TEARDOWN,
      status: NativeHostBridgeStatus.OK,
      body: teardownBody,
    }))).toBe(fixture.worker_recovery_successor_teardown_response);
    const bootstrapKeyBody = encodeNativeHostLocalOwnerBootstrapKeyBody({
      algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
      publicKey: Uint8Array.from({ length: 32 }, (_, index) => 0xc0 + index),
    });
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 13n,
      operation: NativeHostBridgeOperation.LOCAL_OWNER_BOOTSTRAP_KEY,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    }))).toBe(fixture.local_owner_bootstrap_key_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 13n,
      operation: NativeHostBridgeOperation.LOCAL_OWNER_BOOTSTRAP_KEY,
      status: NativeHostBridgeStatus.OK,
      body: bootstrapKeyBody,
    }))).toBe(fixture.local_owner_bootstrap_key_response);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.HELLO_ACK,
      launchNonce: nonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.OK,
      body: lockIdentityBody(),
    }))).toBe(fixture.hello_ack);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 1n,
      operation: NativeHostBridgeOperation.ASSERT_OWNERSHIP,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    }))).toBe(fixture.assert_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 1n,
      operation: NativeHostBridgeOperation.ASSERT_OWNERSHIP,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    }))).toBe(fixture.assert_success_response);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 2n,
      operation: NativeHostBridgeOperation.RESERVE_HOST_HANDLE,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeTextBody(handle),
    }))).toBe(fixture.reserve_response);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 3n,
      operation: NativeHostBridgeOperation.CREATE_HOST_KEY_AT,
      status: NativeHostBridgeStatus.OK,
      body: concat(lengthPrefixed(new TextEncoder().encode(handle)), new Uint8Array([2, 1, 2])),
    }))).toBe(fixture.create_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 3n,
      operation: NativeHostBridgeOperation.CREATE_HOST_KEY_AT,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeDescriptorBody(
        handle,
        1,
        2,
        publicKey,
      ),
    }))).toBe(fixture.descriptor_response);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 4n,
      operation: NativeHostBridgeOperation.HOST_PUBLIC_KEY,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeTextBody(handle),
    }))).toBe(fixture.public_key_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 4n,
      operation: NativeHostBridgeOperation.HOST_PUBLIC_KEY,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeDescriptorBody(handle, 1, 2, publicKey),
    }))).toBe(fixture.public_key_response);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 5n,
      operation: NativeHostBridgeOperation.SIGN_BUNDLE,
      status: NativeHostBridgeStatus.OK,
      body: concat(encodeNativeHostBridgeTextBody(handle), lengthPrefixed(bundlePayload)),
    }))).toBe(fixture.sign_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 5n,
      operation: NativeHostBridgeOperation.SIGN_BUNDLE,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeSignatureBody(signature),
    }))).toBe(fixture.signature_response);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 6n,
      operation: NativeHostBridgeOperation.DESTROY_HOST_KEY,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeTextBody(handle),
    }))).toBe(fixture.destroy_request);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: nonce,
      requestId: 6n,
      operation: NativeHostBridgeOperation.DESTROY_HOST_KEY,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    }))).toBe(fixture.destroy_success_response);
    for (const [fixtureBytes, requestId, operation, status] of [
      [fixture.not_found_response, 7n, NativeHostBridgeOperation.HOST_PUBLIC_KEY, NativeHostBridgeStatus.NOT_FOUND],
      [fixture.invalid_response, 8n, NativeHostBridgeOperation.CREATE_HOST_KEY_AT, NativeHostBridgeStatus.INVALID],
      [fixture.unavailable_response, 9n, NativeHostBridgeOperation.SIGN_BUNDLE, NativeHostBridgeStatus.UNAVAILABLE],
      [fixture.failure_response, 10n, NativeHostBridgeOperation.SIGN_BUNDLE, NativeHostBridgeStatus.FAILURE],
    ] as const) {
      expect(hex(encodeNativeHostBridgeFrame({
        kind: NativeHostBridgeKind.RESPONSE,
        launchNonce: nonce,
        requestId,
        operation,
        status,
        body: new Uint8Array(),
      }))).toBe(fixtureBytes);
    }
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.FATAL,
      launchNonce: nonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.FAILURE,
      body: new Uint8Array(),
    }))).toBe(fixture.fatal);
    expect(hex(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.READY,
      launchNonce: nonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    }))).toBe(fixture.ready);
  });

  test("decodes the exact pinned lock and process-bound hello", () => {
    const frame = decodeNativeHostBridgeFrame(bytes(fixture.hello));
    expect(frame.kind).toBe(NativeHostBridgeKind.HELLO);
    expect(decodeNativeHostBridgeHelloBody(frame.launchNonce, frame.body)).toEqual(hello);
  });

  test("rejects invalid provider projections and missing or trailing HELLO bytes", () => {
    const frame = decodeNativeHostBridgeFrame(bytes(fixture.hello));
    for (const offset of [2, 4]) for (const pair of [[5, 0], [4, 1], [3, 0], [3, 6]]) {
      const body = new Uint8Array(frame.body);
      body[body.length - offset] = pair[0]!;
      body[body.length - offset + 1] = pair[1]!;
      expect(() => decodeNativeHostBridgeHelloBody(frame.launchNonce, body)).toThrow();
    }
    expect(() => decodeNativeHostBridgeHelloBody(
      frame.launchNonce, frame.body.subarray(0, frame.body.length - 2),
    )).toThrow();
    expect(() => decodeNativeHostBridgeHelloBody(
      frame.launchNonce, concat(frame.body, Uint8Array.of(0)),
    )).toThrow();
  });

  test("maps unknown profile bootstrap to non-ready and only ready to ready", () => {
    expect(nativeHostCodexProfileReady({ state: 0, reason: 0 })).toBeFalse();
    expect(nativeHostCodexProfileReady({ state: 4, reason: 0 })).toBeTrue();
  });

  test("rejects framing ambiguity, unknown values, trailing data, and oversize", () => {
    const baseline = bytes(fixture.assert_request);
    for (const mutate of [
      (value: Uint8Array) => { value[7] = 0x43; },
      (value: Uint8Array) => { value[9] = 2; },
      (value: Uint8Array) => { value[10] = 99; },
      (value: Uint8Array) => { value[11] = 1; },
      (value: Uint8Array) => { value[37] = 99; },
      (value: Uint8Array) => { value[39] = 99; },
      (value: Uint8Array) => { value[3] = (value[3] ?? 0) + 1; },
    ]) {
      const candidate = new Uint8Array(baseline);
      mutate(candidate);
      expect(() => decodeNativeHostBridgeFrame(candidate)).toThrow(NativeHostBridgeError);
    }
    expect(() => decodeNativeHostBridgeFrame(baseline.slice(0, -1)))
      .toThrow(NativeHostBridgeError);
    const trailing = new Uint8Array(baseline.byteLength + 1);
    trailing.set(baseline);
    expect(() => decodeNativeHostBridgeFrame(trailing)).toThrow(NativeHostBridgeError);
  });

  test("uses UInt64.max exactly once as the terminal request id", () => {
    const sequence = new NativeHostBridgeRequestSequence(
      0xffff_ffff_ffff_fffen,
    );
    expect(sequence.take()).toBe(0xffff_ffff_ffff_fffen);
    expect(sequence.take()).toBe(0xffff_ffff_ffff_ffffn);
    expect(() => sequence.take()).toThrow(NativeHostBridgeError);
    expect(() => new NativeHostBridgeRequestSequence(0n))
      .toThrow(NativeHostBridgeError);
    expect(() => new NativeHostBridgeRequestSequence(0x1_0000_0000_0000_0000n))
      .toThrow(NativeHostBridgeError);
  });

  test("pins Worker operation parity and preserves opaque generated bodies", () => {
    expect(NativeHostBridgeOperation.WORKER_START).toBe(7);
    expect(NativeHostBridgeOperation.WORKER_ADVANCE).toBe(8);
    expect(NativeHostBridgeOperation.WORKER_ABORT).toBe(9);
    expect(NativeHostBridgeOperation.SIGN_EXECUTION_LEASE).toBe(10);
    expect(NativeHostBridgeOperation.WORKER_FINISH).toBe(11);
    expect(NativeHostBridgeOperation.WORKER_INTERRUPT).toBe(12);
    expect(NativeHostBridgeOperation.WORKER_FORCE_CLEANUP).toBe(13);
    expect(NativeHostBridgeOperation.WORKER_PROVE_ABSENCE).toBe(14);
    expect(NativeHostBridgeOperation.WORKER_PROVIDER_CLEANUP).toBe(15);
    expect(NativeHostBridgeOperation.WORKER_RECOVERY_SUCCESSOR_TEARDOWN).toBe(16);
    expect(NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX).toBe(17);
    expect(NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE).toBe(26);
    expect(NATIVE_HOST_BRIDGE_MAX_CLAUDE_CODE_PAYLOAD).toBe(1_048_620);
    expect(NativeHostBridgeOperation.LOCAL_OWNER_BOOTSTRAP_KEY).toBe(18);
    expect(NATIVE_HOST_CONTROL_FD).toBe(5);
    expect(NATIVE_HOST_BRIDGE_MAX_WORKER_BODY).toBe(1_048_576);
    const body = bytes("0a0365786c");
    for (const operation of [
      NativeHostBridgeOperation.WORKER_START,
      NativeHostBridgeOperation.WORKER_ADVANCE,
      NativeHostBridgeOperation.WORKER_ABORT,
      NativeHostBridgeOperation.WORKER_FINISH,
      NativeHostBridgeOperation.WORKER_INTERRUPT,
      NativeHostBridgeOperation.WORKER_PROVIDER_CLEANUP,
    ]) {
      const frame = {
        kind: NativeHostBridgeKind.REQUEST,
        launchNonce: nonce,
        requestId: 11n,
        operation,
        status: NativeHostBridgeStatus.OK,
        body,
      } as const;
      expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame))).toEqual(frame);
    }
    const exactWorker = {
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 12n,
      operation: NativeHostBridgeOperation.WORKER_ADVANCE,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(NATIVE_HOST_BRIDGE_MAX_WORKER_BODY),
    } as const;
    expect(encodeNativeHostBridgeFrame(exactWorker).byteLength).toBe(1_048_616);
    expect(() => encodeNativeHostBridgeFrame({
      ...exactWorker,
      body: new Uint8Array(NATIVE_HOST_BRIDGE_MAX_WORKER_BODY + 1),
    })).toThrow(new NativeHostBridgeError("malformed"));
    expect(() => encodeNativeHostBridgeFrame({
      ...exactWorker,
      operation: NativeHostBridgeOperation.ASSERT_OWNERSHIP,
      body: new Uint8Array(4_061),
    })).toThrow(new NativeHostBridgeError("malformed"));

    const exactProviderCleanup = {
      ...exactWorker,
      operation: NativeHostBridgeOperation.WORKER_PROVIDER_CLEANUP,
      body: new Uint8Array(
        NATIVE_HOST_BRIDGE_MAX_WORKER_BODY +
          NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE,
      ),
    } as const;
    const exactProviderCleanupFrame = encodeNativeHostBridgeFrame(
      exactProviderCleanup,
    );
    expect(exactProviderCleanupFrame.byteLength).toBe(1_048_676);
    expect(decodeNativeHostBridgeFrame(exactProviderCleanupFrame))
      .toEqual(exactProviderCleanup);
    expect(() => encodeNativeHostBridgeFrame({
      ...exactProviderCleanup,
      body: new Uint8Array(exactProviderCleanup.body.byteLength + 1),
    })).toThrow(new NativeHostBridgeError("malformed"));
    const oversizedProviderCleanupFrame = new Uint8Array(
      exactProviderCleanupFrame.byteLength + 1,
    );
    oversizedProviderCleanupFrame.set(exactProviderCleanupFrame);
    new DataView(oversizedProviderCleanupFrame.buffer).setUint32(
      0,
      oversizedProviderCleanupFrame.byteLength - 4,
      false,
    );
    expect(() => decodeNativeHostBridgeFrame(oversizedProviderCleanupFrame))
      .toThrow(new NativeHostBridgeError("malformed"));
    expect(() => requireNativeHostProviderCleanupBody(exactProviderCleanup.body))
      .not.toThrow();
    expect(() => requireNativeHostProviderCleanupBody(
      new Uint8Array(exactProviderCleanup.body.byteLength + 1),
    )).toThrow(new NativeHostBridgeError("invalid"));
  });

  test("Worker interruption envelope preserves exact generation/body and bounds", () => {
    const body = bytes("0a0365786c");
    expect(encodeNativeHostWorkerInterruptBody(
      0x0102_0304_0506_0708n,
      body,
    )).toEqual(concat(bytes("0102030405060708"), body));
    const exact = encodeNativeHostWorkerInterruptBody(
      1n,
      new Uint8Array(NATIVE_HOST_BRIDGE_MAX_WORKER_BODY),
    );
    expect(exact.byteLength).toBe(1_048_584);
    expect(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 1n,
      operation: NativeHostBridgeOperation.WORKER_INTERRUPT,
      status: NativeHostBridgeStatus.OK,
      body: exact,
    }).byteLength).toBe(1_048_624);
    expect(() => encodeNativeHostWorkerInterruptBody(0n, body))
      .toThrow(new NativeHostBridgeError("invalid"));
    expect(() => encodeNativeHostWorkerInterruptBody(1n, new Uint8Array()))
      .toThrow(new NativeHostBridgeError("invalid"));
    expect(() => encodeNativeHostWorkerInterruptBody(
      1n,
      new Uint8Array(NATIVE_HOST_BRIDGE_MAX_WORKER_BODY + 1),
    )).toThrow(new NativeHostBridgeError("invalid"));
  });

  test("forced-cleanup envelope is the exact generation and interruption digest", () => {
    const digest = Uint8Array.from({ length: 32 }, (_, index) => 0x80 + index);
    const proof = encodeNativeHostWorkerForceCleanupBody(
      0x0102_0304_0506_0708n,
      digest,
    );
    expect(proof).toEqual(concat(bytes("0102030405060708"), digest));
    expect(proof.byteLength).toBe(40);
    const frame = encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 3n,
      operation: NativeHostBridgeOperation.WORKER_FORCE_CLEANUP,
      status: NativeHostBridgeStatus.OK,
      body: proof,
    });
    expect(decodeNativeHostBridgeFrame(frame).body).toEqual(proof);
    expect(() => encodeNativeHostWorkerForceCleanupBody(0n, digest))
      .toThrow(new NativeHostBridgeError("invalid"));
    expect(() => encodeNativeHostWorkerForceCleanupBody(1n, digest.slice(1)))
      .toThrow(new NativeHostBridgeError("invalid"));
    expect(() => encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 3n,
      operation: NativeHostBridgeOperation.WORKER_FORCE_CLEANUP,
      status: NativeHostBridgeStatus.OK,
      body: proof.slice(1),
    })).toThrow(new NativeHostBridgeError("malformed"));
  });

  test("local-owner bootstrap key body is exact public Ed25519 only", () => {
    const publicKey = Uint8Array.from({ length: 32 }, (_, index) => 0xc0 + index);
    const body = encodeNativeHostLocalOwnerBootstrapKeyBody({
      algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
      publicKey,
    });
    expect(body.byteLength).toBe(33);
    expect(body[0]).toBe(1);
    expect(decodeNativeHostLocalOwnerBootstrapKeyBody(body)).toEqual({
      algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
      publicKey,
    });
    expect(() => decodeNativeHostLocalOwnerBootstrapKeyBody(new Uint8Array()))
      .toThrow(new NativeHostBridgeError("protocol"));
    expect(() => decodeNativeHostLocalOwnerBootstrapKeyBody(concat(
      new Uint8Array([2]),
      publicKey,
    ))).toThrow(new NativeHostBridgeError("protocol"));
    expect(() => decodeNativeHostLocalOwnerBootstrapKeyBody(concat(
      new Uint8Array([1]),
      publicKey.slice(0, 31),
    ))).toThrow(new NativeHostBridgeError("protocol"));
    expect(() => decodeNativeHostLocalOwnerBootstrapKeyBody(concat(
      new Uint8Array([1]),
      publicKey,
      new Uint8Array([0]),
    ))).toThrow(new NativeHostBridgeError("protocol"));
  });

});

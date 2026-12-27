import { describe, expect, test } from "bun:test";
import {
  encodeNativeHostBridgeFrame,
  encodeNativeHostPersistentCodexWorkerStartBody,
  encodeNativeHostPersistentClaudeCodeWorkerStartBody,
  encodeNativeHostWorkerAbsenceBody,
  encodeNativeHostWorkerForceCleanupBody,
  encodeNativeHostWorkerInterruptBody,
  encodeNativeHostWorkerStartBody,
  NativeHostBridgeError,
  NativeHostBridgeKind,
  NATIVE_HOST_BRIDGE_MAX_WORKER_BODY,
  NativeHostBridgeOperation,
  NativeHostBridgeStatus,
  NativeHostWorkerRelayClient,
} from "./native-host-bridge.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import {
  bytes,
  nonce,
} from "./native-host-bridge-test-support.ts";

describe("native Host Worker relay", () => {
  test("binds each persistent profile only to its provider seal", async () => {
    const calls: NativeHostBridgeOperation[] = [];
    const channel = {
      request() { throw new Error("unreachable"); },
      async requestAsync(operation: NativeHostBridgeOperation) {
        calls.push(operation); return bytes("0801");
      },
      async controlRequest() { return new Uint8Array(); },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    };
    const codex = { provider: "openai.codex-app-server" as const, sha256: new Uint8Array(32) };
    const claude = { provider: "anthropic.claude-code" as const, sha256: new Uint8Array(32) };
    await new NativeHostWorkerRelayClient(channel).start(
      1n, bytes("0801"), WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1, codex,
    );
    await new NativeHostWorkerRelayClient(channel).start(
      2n, bytes("0801"), WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1, claude,
    );
    expect(calls).toEqual([
      NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX,
      NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE,
    ]);
    for (const [profile, seal] of [
      [WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1, claude],
      [WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1, codex],
    ] as const) {
      await expect(new NativeHostWorkerRelayClient(channel).start(
        3n, bytes("0801"), profile, seal,
      )).rejects.toThrow("invalid");
    }
    await expect(new NativeHostWorkerRelayClient(channel).start(
      4n, bytes("0801"), WorkerLaunchProfile.NONE, codex,
    )).rejects.toThrow("invalid");
  });
  test("persistent Claude Code start uses operation 26 and its exact frame bound", async () => {
    const generation = 9n;
    const lease = bytes("0a0365786c");
    const seal = new Uint8Array(32).fill(0x5a);
    const body = encodeNativeHostPersistentClaudeCodeWorkerStartBody(generation, lease, seal);
    expect(body.byteLength).toBe(8 + 2 + 44 + 32 + lease.byteLength);
    const calls: NativeHostBridgeOperation[] = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { throw new Error("unreachable"); },
      async requestAsync(operation) { calls.push(operation); return bytes("0801"); },
      async controlRequest() { return new Uint8Array(); },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });
    await relay.start(generation, lease, WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1, {
      provider: "anthropic.claude-code", sha256: seal,
    });
    expect(calls).toEqual([NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE]);
    expect(() => encodeNativeHostPersistentClaudeCodeWorkerStartBody(
      generation, new Uint8Array(1_048_499), seal,
    )).toThrow(new NativeHostBridgeError("invalid"));
  });
  test("persistent Codex start uses closed operation 17 while operation 7 stays unchanged", async () => {
    const generation = 0x0102_0304_0506_0708n;
    const lease = bytes("0a0365786c");
    const sealSha256 = new Uint8Array(32).fill(0xa5);
    const ordinary = encodeNativeHostWorkerStartBody(generation, lease);
    expect(ordinary).toEqual(bytes("01020304050607080a0365786c"));

    const profiled = encodeNativeHostPersistentCodexWorkerStartBody(
      generation,
      lease,
      sealSha256,
    );
    expect(profiled).toEqual(bytes(
      "01020304050607080026" +
      "7370616365732e70726f76696465722d73746174652e636f6465782e64656661756c742e7631" +
      "a5".repeat(32) +
      "0a0365786c",
    ));

    const calls: Array<{
      operation: NativeHostBridgeOperation;
      body: Uint8Array<ArrayBufferLike>;
    }> = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { throw new Error("unreachable"); },
      async requestAsync(operation, body) {
        calls.push({ operation, body });
        return bytes("0801");
      },
      async controlRequest() { return new Uint8Array(); },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });
    await relay.start(
      generation,
      lease,
      WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
      { provider: "openai.codex-app-server", sha256: sealSha256 },
    );
    expect(calls).toEqual([{
      operation: NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX,
      body: profiled,
    }]);

    const maximumProfiled = encodeNativeHostPersistentCodexWorkerStartBody(
      1n,
      new Uint8Array(1_048_504),
      sealSha256,
    );
    expect(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 12n,
      operation: NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX,
      status: NativeHostBridgeStatus.OK,
      body: maximumProfiled,
    }).byteLength).toBe(1_048_624);
    expect(() => encodeNativeHostPersistentCodexWorkerStartBody(
      1n, new Uint8Array(1_048_505), sealSha256,
    )).toThrow(new NativeHostBridgeError("invalid"));
    expect(() => encodeNativeHostPersistentCodexWorkerStartBody(
      generation,
      lease,
      new Uint8Array(31),
    )).toThrow(new NativeHostBridgeError("invalid"));
    expect(() => encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 12n,
      operation: NativeHostBridgeOperation.WORKER_START,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(maximumProfiled.byteLength + 1),
    })).toThrow(new NativeHostBridgeError("malformed"));
  });

  test("Worker relay enforces one ordered generation and exact body identity", async () => {
    const start = bytes("0a016c");
    const consumeRequest = bytes("0a0161");
    const consumeResponse = bytes("0a0162");
    const progressRequest = bytes("0a0163");
    const progressResponse = bytes("0a0164");
    const completeRequest = bytes("0a0165");
    const completeResponse = bytes("0a0166");
    const calls: Array<{
      lane: "ordinary" | "control";
      operation: NativeHostBridgeOperation;
      body: Uint8Array<ArrayBufferLike>;
    }> = [];
    const responses = [consumeRequest, progressRequest, completeRequest];
    const relay = new NativeHostWorkerRelayClient({
      request(operation, body) {
        calls.push({ lane: "ordinary", operation, body });
        return responses.shift() ?? new Uint8Array();
      },
      async requestAsync(operation, body) {
        calls.push({ lane: "ordinary", operation, body });
        return responses.shift() ?? new Uint8Array();
      },
      async controlRequest(operation, body) {
        calls.push({ lane: "control", operation, body });
        return new Uint8Array();
      },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    });

    expect(await relay.start(42n, start)).toBe(consumeRequest);
    expect(await relay.advance(consumeResponse)).toBe(progressRequest);
    expect(await relay.advance(progressResponse)).toBe(completeRequest);
    expect((await relay.finish(completeResponse)).byteLength).toBe(0);
    expect(calls).toEqual([
      {
        lane: "ordinary",
        operation: NativeHostBridgeOperation.WORKER_START,
        body: encodeNativeHostWorkerStartBody(42n, start),
      },
      {
        lane: "ordinary",
        operation: NativeHostBridgeOperation.WORKER_ADVANCE,
        body: consumeResponse,
      },
      {
        lane: "ordinary",
        operation: NativeHostBridgeOperation.WORKER_ADVANCE,
        body: progressResponse,
      },
      {
        lane: "control",
        operation: NativeHostBridgeOperation.WORKER_FINISH,
        body: completeResponse,
      },
    ]);
    await expect(relay.advance(completeResponse)).rejects.toEqual(
      new NativeHostBridgeError("protocol"),
    );
  });

  test("Worker relay rejects empty, oversized, duplicate start, and aborts active work", async () => {
    const requests: NativeHostBridgeOperation[] = [];
    const relay = new NativeHostWorkerRelayClient({
      request(operation) {
        requests.push(operation);
        return operation === NativeHostBridgeOperation.WORKER_START
          ? bytes("0801")
          : new Uint8Array();
      },
      async requestAsync(operation) {
        requests.push(operation);
        return operation === NativeHostBridgeOperation.WORKER_START
          ? bytes("0801")
          : new Uint8Array();
      },
      async controlRequest(operation) {
        requests.push(operation);
        return new Uint8Array();
      },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    });
    await expect(relay.start(1n, new Uint8Array())).rejects
      .toEqual(new NativeHostBridgeError("invalid"));
    await expect(relay.start(
      1n,
      new Uint8Array(NATIVE_HOST_BRIDGE_MAX_WORKER_BODY + 1),
    )).rejects.toEqual(new NativeHostBridgeError("invalid"));
    await expect(relay.start(0n, bytes("0801"))).rejects
      .toEqual(new NativeHostBridgeError("invalid"));
    await relay.start(9n, bytes("0801"));
    await expect(relay.start(9n, bytes("0801"))).rejects
      .toEqual(new NativeHostBridgeError("protocol"));
    expect(relay.abort(bytes("0a0178"))).toEqual(new Uint8Array());
    expect(() => relay.abort(bytes("0a0178"))).toThrow(new NativeHostBridgeError("protocol"));
    expect(requests).toEqual([
      NativeHostBridgeOperation.WORKER_START,
      NativeHostBridgeOperation.WORKER_ABORT,
    ]);
  });

  test("Worker relay withdraws local generation after a broker status error", async () => {
    let failAdvance = true;
    const relay = new NativeHostWorkerRelayClient({
      request(operation) {
        if (operation === NativeHostBridgeOperation.WORKER_ADVANCE && failAdvance) {
          failAdvance = false;
          throw new NativeHostBridgeError("unavailable");
        }
        return bytes("0801");
      },
      async requestAsync(operation) {
        if (operation === NativeHostBridgeOperation.WORKER_ADVANCE && failAdvance) {
          failAdvance = false;
          throw new NativeHostBridgeError("unavailable");
        }
        return bytes("0801");
      },
      async controlRequest() { return new Uint8Array(); },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    });
    await relay.start(7n, bytes("0801"));
    await expect(relay.advance(bytes("0802"))).rejects.toEqual(
      new NativeHostBridgeError("unavailable"),
    );
    expect(await relay.start(8n, bytes("0803"))).toEqual(bytes("0801"));
  });

  test("Worker interruption and finish use the independent generation-bound control lane", async () => {
    const start = bytes("0a0161");
    const interruption = bytes("0a0162");
    const acknowledgement = bytes("0a0163");
    const finalization = bytes("0a0164");
    const calls: Array<{
      operation: NativeHostBridgeOperation;
      body: Uint8Array<ArrayBufferLike>;
    }> = [];
    const relay = new NativeHostWorkerRelayClient({
      request(operation) {
        expect(operation).toBe(NativeHostBridgeOperation.WORKER_START);
        return bytes("0801");
      },
      async requestAsync() { return bytes("0801"); },
      async controlRequest(operation, body) {
        calls.push({ operation, body });
        return operation === NativeHostBridgeOperation.WORKER_INTERRUPT
          ? acknowledgement
          : new Uint8Array();
      },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    });

    relay.start(0x0102_0304_0506_0708n, start);
    expect(await relay.interrupt(0x0102_0304_0506_0708n, interruption)).toBe(acknowledgement);
    expect(await relay.finish(finalization)).toEqual(new Uint8Array());
    expect(calls).toEqual([
      {
        operation: NativeHostBridgeOperation.WORKER_INTERRUPT,
        body: encodeNativeHostWorkerInterruptBody(
          0x0102_0304_0506_0708n,
          interruption,
        ),
      },
      {
        operation: NativeHostBridgeOperation.WORKER_FINISH,
        body: finalization,
      },
    ]);
    await expect(relay.interrupt(0x0102_0304_0506_0708n, interruption))
      .rejects.toEqual(new NativeHostBridgeError("protocol"));
  });

  test("absence proof is an exact generation-only control exchange", async () => {
    const generation = 0x0102_0304_0506_0708n;
    const proof = encodeNativeHostWorkerAbsenceBody(generation);
    expect(proof).toEqual(bytes("0102030405060708"));
    expect(() => encodeNativeHostWorkerAbsenceBody(0n))
      .toThrow(new NativeHostBridgeError("invalid"));
    const operations: NativeHostBridgeOperation[] = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { throw new Error("absence must not use the ordinary lane"); },
      requestAsync() { throw new Error("absence must not use the ordinary lane"); },
      async controlRequest(operation, body) {
        operations.push(operation);
        return new Uint8Array(body);
      },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });
    expect(await relay.proveAbsence(generation)).toEqual(proof);
    expect(operations).toEqual([NativeHostBridgeOperation.WORKER_PROVE_ABSENCE]);
    expect(() => encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: nonce,
      requestId: 3n,
      operation: NativeHostBridgeOperation.WORKER_PROVE_ABSENCE,
      status: NativeHostBridgeStatus.OK,
      body: proof.slice(1),
    })).toThrow(new NativeHostBridgeError("malformed"));
  });

  test("forced cleanup bypasses a blocked interruption and fences terminal replay", async () => {
    const generation = 19n;
    const digest = Uint8Array.from({ length: 32 }, (_, index) => index);
    let resolveInterruption: ((body: Uint8Array) => void) | undefined;
    const calls: Array<{ operation: NativeHostBridgeOperation; body: Uint8Array }> = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { return bytes("0801"); },
      async requestAsync() { return bytes("0801"); },
      controlRequest(operation, body) {
        calls.push({ operation, body: new Uint8Array(body) });
        if (operation === NativeHostBridgeOperation.WORKER_INTERRUPT) {
          return new Promise((resolve) => { resolveInterruption = resolve; });
        }
        return Promise.resolve(new Uint8Array(body));
      },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });

    relay.start(generation, bytes("0801"));
    const pendingInterruption = relay.interrupt(generation, bytes("0802"));
    const proof = await relay.forceCleanup(generation, digest);
    expect(proof).toEqual(encodeNativeHostWorkerForceCleanupBody(generation, digest));
    expect(await relay.forceCleanup(generation, digest)).toEqual(proof);
    await expect(relay.forceCleanup(generation, Uint8Array.of(...digest.slice(0, 31), 0xff)))
      .rejects.toEqual(new NativeHostBridgeError("invalid"));
    expect(calls.map(({ operation }) => operation)).toEqual([
      NativeHostBridgeOperation.WORKER_INTERRUPT,
      NativeHostBridgeOperation.WORKER_FORCE_CLEANUP,
    ]);

    relay.start(20n, bytes("0803"));
    expect(await relay.forceCleanup(generation, digest)).toEqual(proof);
    resolveInterruption?.(bytes("0804"));
    expect(await pendingInterruption).toEqual(bytes("0804"));
    expect(await relay.advance(bytes("0805"))).toEqual(bytes("0801"));
  });

  test("replacement control client queries an exact cached forced-cleanup proof", async () => {
    const generation = 29n;
    const digest = new Uint8Array(32).fill(0x3c);
    const operations: NativeHostBridgeOperation[] = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { throw new Error("recovery must not use the ordinary channel"); },
      requestAsync() { throw new Error("recovery must not use the ordinary channel"); },
      async controlRequest(operation, body) {
        operations.push(operation);
        return new Uint8Array(body);
      },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });

    expect(await relay.forceCleanup(generation, digest)).toEqual(
      encodeNativeHostWorkerForceCleanupBody(generation, digest),
    );
    expect(await relay.forceCleanup(generation, digest)).toEqual(
      encodeNativeHostWorkerForceCleanupBody(generation, digest),
    );
    expect(operations).toEqual([NativeHostBridgeOperation.WORKER_FORCE_CLEANUP]);
  });

  test("recovery-successor teardown overtakes a blocked start without resurrection", async () => {
    let resolveFirstStart: ((body: Uint8Array) => void) | undefined;
    let startCount = 0;
    const controlCalls: Array<{
      operation: NativeHostBridgeOperation;
      body: Uint8Array;
    }> = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { throw new Error("start must not use the blocking request path"); },
      requestAsync(operation) {
        expect(operation).toBe(NativeHostBridgeOperation.WORKER_START);
        startCount += 1;
        if (startCount === 1) {
          return new Promise<Uint8Array>((resolve) => {
            resolveFirstStart = resolve;
          });
        }
        return Promise.resolve(bytes("0802"));
      },
      async controlRequest(operation, body) {
        controlCalls.push({ operation, body: Uint8Array.from(body) });
        return Uint8Array.from(body);
      },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });
    const digest = new Uint8Array(32).fill(0x6d);
    const firstStart = relay.start(41n, bytes("0801"));
    expect(await relay.teardownRecoverySuccessor(41n, digest)).toEqual(
      encodeNativeHostWorkerForceCleanupBody(41n, digest),
    );
    resolveFirstStart?.(bytes("0803"));
    await expect(firstStart).rejects.toEqual(new NativeHostBridgeError("invalid"));
    expect(controlCalls).toEqual([{
      operation: NativeHostBridgeOperation.WORKER_RECOVERY_SUCCESSOR_TEARDOWN,
      body: encodeNativeHostWorkerForceCleanupBody(41n, digest),
    }]);
    expect(await relay.start(42n, bytes("0804"))).toEqual(bytes("0802"));
  });

  test("control interruption and finish bypass a pending ordinary advance", async () => {
    let resolveAdvance: ((body: Uint8Array) => void) | undefined;
    const controlOperations: NativeHostBridgeOperation[] = [];
    const relay = new NativeHostWorkerRelayClient({
      request() { return bytes("0801"); },
      requestAsync(operation) {
        if (operation === NativeHostBridgeOperation.WORKER_START) {
          return Promise.resolve(bytes("0801"));
        }
        return new Promise<Uint8Array>((resolve) => { resolveAdvance = resolve; });
      },
      async controlRequest(operation) {
        controlOperations.push(operation);
        return operation === NativeHostBridgeOperation.WORKER_INTERRUPT
          ? bytes("0802")
          : new Uint8Array();
      },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    });

    await relay.start(7n, bytes("0801"));
    const pendingAdvance = relay.advance(bytes("0802"));
    expect(await relay.interrupt(7n, bytes("0803"))).toEqual(bytes("0802"));
    expect(await relay.finish(bytes("0804"))).toEqual(new Uint8Array());
    expect(controlOperations).toEqual([
      NativeHostBridgeOperation.WORKER_INTERRUPT,
      NativeHostBridgeOperation.WORKER_FINISH,
    ]);
    resolveAdvance?.(bytes("0805"));
    expect(await pendingAdvance).toEqual(bytes("0805"));
    expect(await relay.start(8n, bytes("0806"))).toEqual(bytes("0801"));
  });
});

import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { HarnessState, HarnessDescriptorSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  BeginHarnessAuthenticationRequestSchema,
  BeginHarnessAuthenticationResponseSchema,
  CancelHarnessAuthenticationResponseSchema,
  ListHarnessesRequestSchema,
  ListHarnessesResponseSchema,
  ProbeHarnessResponseSchema,
  type ProbeHarnessResponse,
  ProbeHarnessRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { HarnessServiceRuntimeError } from "./harness-service-runtime.ts";
import { HarnessProviderService } from "./harness-provider-service.ts";
import { CODEX_HARNESS_REF } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";

const viewer = {
  principalUid: "prn_0198f100000070008000000000000001",
  sessionUid: "ses_0198f100000070008000000000000002",
  clientUid: "cli_0198f100000070008000000000000003",
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function provider(ref: string, recovered = true) {
  const calls: string[] = [];
  const service = {
    isRecovered: () => recovered,
    listHarnesses: () => create(ListHarnessesResponseSchema, {
      harnesses: [create(HarnessDescriptorSchema, {
        harnessRef: ref,
        displayName: ref,
        state: HarnessState.READY,
      })],
    }),
    probeHarness: async (request: { harnessRef: string }) => {
      calls.push(`probe:${request.harnessRef}`);
      return create(ProbeHarnessResponseSchema, { harness: create(HarnessDescriptorSchema, { harnessRef: ref }) });
    },
    beginHarnessAuthentication: async (request: { harnessRef: string }) => {
      calls.push(`begin:${request.harnessRef}`);
      return create(BeginHarnessAuthenticationResponseSchema, { authenticationRef: `auth-${ref}` });
    },
    cancelHarnessAuthentication: async (request: { harnessRef: string }) => {
      calls.push(`cancel:${request.harnessRef}`);
      return create(CancelHarnessAuthenticationResponseSchema, { harness: create(HarnessDescriptorSchema, { harnessRef: ref }) });
    },
    adoptGoverningGrantCutoff: () => { calls.push("adopt"); },
    handleGoverningGrantRevoked: async () => { calls.push("revoked"); return ref === CODEX_HARNESS_REF; },
    handleGoverningGrantExpired: async () => { calls.push("expired"); return false; },
    expireDueFlow: async () => { calls.push("expire"); return ref === CLAUDE_CODE_HARNESS_REF; },
    nextExpiryDeadlineMilliseconds: () => ref === CODEX_HARNESS_REF ? 20 : 10,
  };
  return { service, calls };
}

describe("HarnessProviderService", () => {
  test("rejects invalid limits and viewer changes before returning another page", () => {
    const service = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, provider(CODEX_HARNESS_REF).service],
      [CLAUDE_CODE_HARNESS_REF, provider(CLAUDE_CODE_HARNESS_REF).service],
    ]));
    for (const limit of [0, -1, 1.5, NaN, Infinity, 0x100000000]) {
      expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, { limit }), viewer))
        .toThrow(HarnessServiceRuntimeError);
    }
    const cursor = service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1 }), viewer).nextCursor;
    for (const changed of [{ ...viewer, principalUid: "prn_0198f100000070008000000000000005" },
      { ...viewer, clientUid: "cli_0198f100000070008000000000000006" }]) {
      expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1, cursor }), changed))
        .toThrow(HarnessServiceRuntimeError);
    }
  });

  test("a failing earlier provider cannot skip the later provider's grant cutoff", async () => {
    const codex = provider(CODEX_HARNESS_REF);
    const claude = provider(CLAUDE_CODE_HARNESS_REF);
    const failure = new Error("cutoff failed");
    codex.service.handleGoverningGrantRevoked = async () => { throw failure; };
    codex.service.adoptGoverningGrantCutoff = () => { throw failure; };
    const service = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, codex.service], [CLAUDE_CODE_HARNESS_REF, claude.service],
    ]));
    const grant = "grt_0198f100000070008000000000000004";
    expect(() => service.adoptGoverningGrantCutoff(grant)).toThrow(failure);
    await expect(service.handleGoverningGrantRevoked(grant)).rejects.toBe(failure);
    expect(claude.calls).toEqual(["adopt", "revoked"]);
  });

  test("lists deterministic pages and authenticates the opaque cursor", () => {
    const codex = provider(CODEX_HARNESS_REF);
    const claude = provider(CLAUDE_CODE_HARNESS_REF);
    const service = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, codex.service], [CLAUDE_CODE_HARNESS_REF, claude.service],
    ]));
    const first = service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1 }), viewer);
    expect(first.harnesses.map((item) => item.harnessRef)).toEqual([CODEX_HARNESS_REF]);
    expect(first.nextCursor).toBeDefined();
    const second = service.listHarnesses(create(ListHarnessesRequestSchema, {
      limit: 1, cursor: first.nextCursor,
    }), viewer);
    expect(second.harnesses.map((item) => item.harnessRef)).toEqual([CLAUDE_CODE_HARNESS_REF]);
    expect(second.nextCursor).toBeUndefined();
    expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, {
      limit: 1, cursor: first.nextCursor,
    }), { ...viewer, sessionUid: "ses_0198f100000070008000000000000004" })).toThrow(HarnessServiceRuntimeError);
    expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1, cursor: "bad" }), viewer))
      .toThrow(HarnessServiceRuntimeError);
    expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1, cursor: `${first.nextCursor}x` }), viewer))
      .toThrow(HarnessServiceRuntimeError);
    const other = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, codex.service], [CLAUDE_CODE_HARNESS_REF, claude.service],
    ]));
    expect(() => other.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1, cursor: first.nextCursor }), viewer))
      .toThrow(HarnessServiceRuntimeError);
  });

  test("requires every provider recovered and routes exact provider operations", async () => {
    const codex = provider(CODEX_HARNESS_REF);
    const claude = provider(CLAUDE_CODE_HARNESS_REF, false);
    const service = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, codex.service], [CLAUDE_CODE_HARNESS_REF, claude.service],
    ]));
    expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 2 }), viewer))
      .toThrow(HarnessServiceRuntimeError);
    (claude.service.isRecovered as () => boolean) = () => true;
    await service.probeHarness(create(ProbeHarnessRequestSchema, { harnessRef: CLAUDE_CODE_HARNESS_REF }), viewer);
    await service.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
      harnessRef: CODEX_HARNESS_REF, modeRef: "auth.host_login", idempotencyKey: "once",
    }), viewer);
    expect(claude.calls).toContain(`probe:${CLAUDE_CODE_HARNESS_REF}`);
    expect(codex.calls).toContain(`begin:${CODEX_HARNESS_REF}`);
  });

  test("stopAccepting rejects new public operations and whenIdle waits for held probes", async () => {
    const held = deferred<ProbeHarnessResponse>();
    const codex = provider(CODEX_HARNESS_REF);
    codex.service.probeHarness = async () => held.promise;
    const service = new HarnessProviderService(new Map([[CODEX_HARNESS_REF, codex.service]]));

    const pending = service.probeHarness(
      create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF }), viewer,
    );
    await Promise.resolve();
    service.stopAccepting();
    await expect(service.beginHarnessAuthentication(
      create(BeginHarnessAuthenticationRequestSchema, {
        harnessRef: CODEX_HARNESS_REF, modeRef: "auth.host_login", idempotencyKey: "after-stop",
      }), viewer,
    )).rejects.toMatchObject({ code: "UNAVAILABLE" });

    let idle = false;
    const idlePromise = service.whenIdle().then(() => { idle = true; });
    await Promise.resolve();
    expect(idle).toBe(false);
    held.resolve(create(ProbeHarnessResponseSchema, {
      harness: create(HarnessDescriptorSchema, { harnessRef: CODEX_HARNESS_REF }),
    }));
    await pending;
    await idlePromise;
    expect(idle).toBe(true);
  });

  test("dispatches lifecycle in registry order and returns aggregate state", async () => {
    const codex = provider(CODEX_HARNESS_REF);
    const claude = provider(CLAUDE_CODE_HARNESS_REF);
    const service = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, codex.service], [CLAUDE_CODE_HARNESS_REF, claude.service],
    ]));
    expect(await service.handleGoverningGrantRevoked("grt_0198f100000070008000000000000004")).toBe(true);
    expect(codex.calls).toEqual(["revoked"]);
    expect(claude.calls).toEqual(["revoked"]);
    expect(await service.expireDueFlow()).toBe(true);
    expect(service.nextExpiryDeadlineMilliseconds()).toBe(10);
  });

  test("rejects unknown routes, denied reads, and partial provider descriptors", () => {
    const codex = provider(CODEX_HARNESS_REF);
    const claude = provider(CLAUDE_CODE_HARNESS_REF);
    const denied = provider(CLAUDE_CODE_HARNESS_REF);
    denied.service.listHarnesses = () => { throw new HarnessServiceRuntimeError("PERMISSION_DENIED"); };
    const service = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, codex.service], [CLAUDE_CODE_HARNESS_REF, denied.service],
    ]));
    expect(() => service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 2 }), viewer))
      .toThrow(HarnessServiceRuntimeError);
    expect(() => service.probeHarness(create(ProbeHarnessRequestSchema, { harnessRef: "unknown.harness" }), viewer))
      .toThrow(HarnessServiceRuntimeError);
    const invalid = new HarnessProviderService(new Map([
      [CODEX_HARNESS_REF, provider("wrong.harness").service], [CLAUDE_CODE_HARNESS_REF, claude.service],
    ]));
    expect(() => invalid.listHarnesses(create(ListHarnessesRequestSchema, { limit: 2 }), viewer))
      .toThrow(HarnessServiceRuntimeError);
  });
});

test("Host target mapping is authoritative on List and Probe without mutating provider snapshots", async () => {
  const ref = CODEX_HARNESS_REF;
  const uid = "agt_0198f100000070008000000000000010";
  const source = provider(ref).service;
  const service = new HarnessProviderService(new Map([[ref, source]]), new Map([[ref, [uid]]]));
  expect(service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 10 }), viewer).harnesses[0]?.targetAgentUids).toEqual([uid]);
  expect((await service.probeHarness(create(ProbeHarnessRequestSchema, { harnessRef: ref }), viewer)).harness?.targetAgentUids).toEqual([uid]);
  expect(source.listHarnesses().harnesses[0]?.targetAgentUids).toEqual([]);
  expect(() => new HarnessProviderService(new Map([[ref, source]]), new Map([[ref, ["not-an-agent"]]]))).toThrow();
});

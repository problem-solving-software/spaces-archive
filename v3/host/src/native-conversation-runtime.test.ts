import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";

import {
  createNativeConversationAuthorization,
  createNativeConversationRuntime,
  stopNativeConversationAndWithdrawEndpoint,
  waitForNativeConversationTermination,
  type NativeConversationDispatchOptions,
  type NativeConversationRuntimeFactories,
} from "./native-conversation-runtime.ts";
import { createNativeHarnessEnrollmentRuntime } from "./native-harness-enrollment-composition.ts";
import type { HostSecurityIdentity } from "./durable-host-security-types.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
import { HostedAgentExecutionRuntime } from "./hosted-agent-execution-runtime.ts";
import { createNativeHostedCodexActivation } from "./native-hosted-codex-activation.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import {
  keyPair,
  NOW,
  openPrepared,
  sign,
  timestamp,
} from "./host-worker-execution-test-support.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  INSTALLED_CODEX_EXECUTABLE_PATH,
  INSTALLED_CODEX_RUNTIME_BINDING_REF,
  INSTALLED_CODEX_SIGNING_IDENTIFIER,
  INSTALLED_CODEX_TEAM_IDENTIFIER,
} from "../../shared/ts/installed-codex-profile.ts";
import { TurnSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PrincipalKind, PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { HostedAgentDispatchWork } from "./hosted-agent-dispatch-service.ts";

const owner = "pri_018f0e7e2a0b70008000000000000001";
const other = "pri_018f0e7e2a0b70008000000000000002";

function identity(): HostSecurityIdentity {
  return {
    hostUid: "host_018f0e7e2a0b70008000000000000001",
    activeSigningKey: {} as HostSecurityIdentity["activeSigningKey"],
    activeSigningKeyFingerprint: new Uint8Array(32),
    activeKeyProtection: "test-only" as never,
    localOwnerPrincipal: { principalUid: owner } as HostSecurityIdentity["localOwnerPrincipal"],
    localOwnerParticipant: {} as HostSecurityIdentity["localOwnerParticipant"],
  };
}

function hostedIdentity(ids: {
  readonly agentUid?: string;
  readonly principalUid?: string;
  readonly participantUid?: string;
} = {}): HostedAgentIdentity {
  const agentUid = ids.agentUid ?? "agt_018f0e7e2a0b70008000000000000003";
  const principalUid = ids.principalUid ?? "pri_018f0e7e2a0b70008000000000000003";
  const participantUid = ids.participantUid ?? "prt_018f0e7e2a0b70008000000000000003";
  return {
    agentUid,
    principalUid,
    participantUid,
    runtimeBindingRef: INSTALLED_CODEX_RUNTIME_BINDING_REF,
    principal: create(PrincipalSchema, {
      principalUid,
      kind: PrincipalKind.HOSTED_AGENT,
      displayName: "Codex",
    }),
    participant: create(ParticipantSchema, {
      participantUid,
      principalUid,
      agentUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Codex",
    }),
  };
}

function activation(hosted = hostedIdentity()) {
  const digest = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
  return createNativeHostedCodexActivation({
    bridge: {
      codexPreflight: () => ({
        canonicalExecutablePath: INSTALLED_CODEX_EXECUTABLE_PATH,
        signingIdentifier: INSTALLED_CODEX_SIGNING_IDENTIFIER,
        teamIdentifier: INSTALLED_CODEX_TEAM_IDENTIFIER,
        hardenedRuntime: true,
        version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
        schemaSha256: digest(CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256),
        v2SchemaSha256: digest(CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256),
        cdHash: new Uint8Array(20).fill(3),
        device: 4n,
        inode: 5n,
        size: 6n,
        modificationTimeSeconds: 7n,
        modificationTimeNanoseconds: 8,
      }),
    },
    security: { ensureInternalHostedAgent: () => hosted } as never,
  });
}

describe("native conversation authorization", () => {
  test("omits production enrollment when live authorization/readiness sources are unavailable", () => {
    const bridge = {
      requestAsync: async () => new Uint8Array(),
      controlRequest: async () => new Uint8Array(),
    } as never;
    expect(createNativeHarnessEnrollmentRuntime({
      bridge,
      ledgerPath: "/not-opened.sqlite3",
      hostUid: identity().hostUid,
      ownerPrincipalUid: owner,
      sealSha256: new Uint8Array(32),
      installationTrusted: true,
    })).toBeUndefined();
  });

  test("is pure local-owner-only authorization", () => {
    const policy = createNativeConversationAuthorization(identity());
    const capability = { name: "core.conversation", version: 1 } as never;

    expect(policy.grantCapability(owner, capability)).toBe(true);
    expect(policy.grantCapability(other, capability)).toBe(false);
    expect(policy.grantCapability(owner, { name: "profile.work", version: 1 } as never)).toBe(false);
    expect(policy.authorize({
      principalUid: owner,
      participantUid: "prt_018f0e7e2a0b70008000000000000001",
      capability: "core.attention",
      level: 1,
      scope: { hostWide: true },
    })).toEqual({ allowed: true });
  });

  test("fails closed for non-owner and unserved capabilities", () => {
    const policy = createNativeConversationAuthorization(identity());
    const denied = policy.authorize({
      principalUid: other,
      participantUid: "prt_018f0e7e2a0b70008000000000000002",
      capability: "profile.work",
      level: 1,
      scope: { hostWide: true },
    });

    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.askUid).toBeUndefined();
  });
});

function runtimeOptions(
  events: string[],
  serveFailure = false,
  listenerStopFailure = false,
  captureFailure?: (fail: (error: unknown) => void) => void,
) {
  const repository = {
    askStorageLimits: () => ({
      maxPendingAsksPerSpace: 8,
      maxPendingAsksHostWide: 8,
      maxAskPageSize: 16,
    }),
    close: () => events.push("repository.close"),
  };
  const uid = {
    mint: (prefix: string) => `${prefix}_018f0e7e2a0b70008000000000000001`,
    close: () => events.push("uid.close"),
  };
  const hosted = {
    coordinator: {},
    start: async () => events.push("hosted.start"),
    stop: async () => events.push("hosted.stop"),
    onRuntimeFailed: (callback: (error: unknown) => void) => {
      captureFailure?.(callback);
      return () => {};
    },
  };
  const factories: NativeConversationRuntimeFactories = {
    repository: () => repository as never,
    uidAllocator: () => uid as never,
    hostedAgentRuntime: () => hosted as never,
    serve: async (configuration) => {
      events.push("serve.begin");
      await configuration.hostedAgentRuntime.start();
      if (serveFailure) throw new Error("serve failed");
      events.push("listener.bound");
      return {
        router: {} as never,
        listener: {
          port: 43001,
          stop: async () => {
            events.push("listener.stop");
            await hosted.stop();
            if (listenerStopFailure) throw new Error("listener stop failed");
          },
        } as never,
      };
    },
  };
  return {
    bridge: {} as never,
    security: {
      observeClosure: () => () => {},
      serverHello: (template: unknown) => template,
      signWithHostIdentity: () => new Uint8Array(64),
    } as never,
    identity: identity(),
    paths: { ledgerPath: "/tmp/ignored-ledger", uidStatePath: "/tmp/ignored-uid" },
    factories,
  };
}

describe("native conversation runtime lifecycle", () => {
  test("reports configured native Intelligence availability through the health surface", async () => {
    const readHealth = async (hostedCodex?: {
      readonly identity: HostedAgentIdentity;
      readonly activation?: ReturnType<typeof activation>;
      readonly workspacePath?: string;
    }) => {
      const events: string[] = [];
      const options = runtimeOptions(events);
      let configuredSubsystems: readonly string[] = [];
      let snapshot: readonly { subsystemRef: string; state: HealthState; diagnosticRef?: string }[] = [];
      const serve = options.factories.serve!;
      const runtime = createNativeConversationRuntime({
        ...options,
        ...(hostedCodex === undefined ? {} : { hostedCodex }),
        factories: {
          ...options.factories,
          serve: async (configuration) => {
            configuredSubsystems = configuration.routerConfiguration.healthProvider.configuredSubsystems;
            snapshot = await configuration.routerConfiguration.healthProvider.snapshot();
            return serve(configuration);
          },
        },
      });
      await runtime.start();
      await runtime.stop();
      return { configuredSubsystems, snapshot };
    };

    const unavailable = await readHealth();
    expect(unavailable.configuredSubsystems).not.toContain("host.intelligence");

  });

  test("keeps hosted dispatch fail-closed without activation and pins Codex harness", async () => {
    const events: string[] = [];
    const options = runtimeOptions(events);
    let dispatch: {
      readonly allowedHarnessRefs: readonly string[];
      readonly prepareExecution: (...args: never[]) => unknown;
    } | undefined;
    const original = options.factories.hostedAgentRuntime!;
    const factories = {
      ...options.factories,
      hostedAgentRuntime: (input: Parameters<typeof original>[0]) => {
        dispatch = (input as unknown as { dispatch: typeof dispatch }).dispatch;
        return original(input);
      },
    };
    const runtime = createNativeConversationRuntime({ ...options, factories });
    await runtime.start();
    expect(dispatch?.allowedHarnessRefs).toEqual(["openai.codex-app-server", "apple.foundation-models"]);
    expect(dispatch?.prepareExecution({} as never)).toBeUndefined();
    await runtime.stop();
  });

  test("activates only the exact durable Codex target through the cached-seal Worker seam", async () => {
    const events: string[] = [];
    const options = runtimeOptions(events);
    const repository = openPrepared();
    const hosted = hostedIdentity({
      agentUid: "agt_agent",
      principalUid: "pri_agent",
      participantUid: "prt_agent",
    });
    const admitted = activation(hosted);
    repository.admitParticipant("spc_alpha", create(ParticipantSchema, {
      participantUid: "prt_foreign",
      principalUid: "pri_foreign",
      agentUid: "agt_foreign",
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Foreign hosted agent",
      createdAt: timestamp(-45),
    }));
    let requiredParticipants: readonly HostedAgentIdentity["participant"][] = [];
    const capture: { dispatch?: NativeConversationDispatchOptions } = {};
    const starts: Array<{
      readonly profile: WorkerLaunchProfile | undefined;
      readonly digest: Uint8Array | undefined;
    }> = [];
    const snapshot = repository.snapshot("spc_alpha");
    const work: HostedAgentDispatchWork = {
      dispatch: snapshot.dispatches.find(({ dispatchUid }) => dispatchUid === "dsp_one")!,
      inputTurn: snapshot.turns.find(({ turnUid }) => turnUid === "trn_input")!,
      targetTurn: snapshot.turns.find(({ turnUid }) => turnUid === "trn_agent")!,
    };
    const runtime = createNativeConversationRuntime({
      ...options,
      now: () => NOW,
      bridge: {
        codexPreflight() {
          throw new Error("operation 19 must not be re-read after activation");
        },
        workerStart(_generation, _body, profile, digest) {
          starts.push({
            profile,
            digest: digest === undefined ? undefined : Uint8Array.from(digest),
          });
          throw new Error("acceptance fixture stops after operation 17");
        },
        workerAdvance() { throw new Error("unreachable"); },
        workerInterrupt() { throw new Error("unreachable"); },
        workerFinish() { throw new Error("unreachable"); },
        workerAbort() { return new Uint8Array(); },
      },
      security: {
        observeClosure: () => () => {},
        serverHello: (template: unknown) => template,
        signWithHostIdentity: (payload: Uint8Array) => sign(null, payload, keyPair.privateKey),
      } as never,
      hostedCodex: {
        identity: hosted,
        activation: admitted,
        workspacePath: "/private/tmp",
      },
      factories: {
        ...options.factories,
        repository: (_path, _now, participants) => {
          requiredParticipants = participants;
          return repository;
        },
        hostedAgentRuntime: (input) => {
          capture.dispatch = input.dispatch;
          return new HostedAgentExecutionRuntime(input);
        },
      },
    });
    const prepared = capture.dispatch!.prepareExecution(work);
    expect(prepared).toBeUndefined();
    expect(capture.dispatch!.prepareExecution({
      ...work,
      targetTurn: create(TurnSchema, { ...work.targetTurn, participantUid: "prt_owner" }),
    })).toBeUndefined();
    expect(capture.dispatch!.prepareExecution({
      ...work,
      targetTurn: create(TurnSchema, { ...work.targetTurn, participantUid: "prt_foreign" }),
    })).toBeUndefined();

    await runtime.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requiredParticipants).toEqual([identity().localOwnerParticipant, hosted.participant]);
    expect(starts).toEqual([]);
    await runtime.stop();
  });

  test("samples independent Claude readiness before preparing the selected participant", async () => {
    const events: string[] = [];
    const options = runtimeOptions(events);
    const repository = openPrepared();
    const hosted = hostedIdentity({ agentUid: "agt_agent", principalUid: "pri_agent", participantUid: "prt_agent" });
    let claudeReady = false;
    let dispatch: NativeConversationDispatchOptions | undefined;
    const runtime = createNativeConversationRuntime({
      ...options,
      hostedClaudeCode: { identity: hosted, workspacePath: "/private/tmp", modelRef: "claude-sonnet", executionReady: () => claudeReady },
      factories: {
        ...options.factories,
        repository: () => repository,
        hostedAgentRuntime: (input) => { dispatch = input.dispatch; return new HostedAgentExecutionRuntime(input); },
      },
    });
    const snapshot = repository.snapshot("spc_alpha");
    const work = {
      dispatch: snapshot.dispatches.find(({ dispatchUid }) => dispatchUid === "dsp_one")!,
      inputTurn: snapshot.turns.find(({ turnUid }) => turnUid === "trn_input")!,
      targetTurn: snapshot.turns.find(({ turnUid }) => turnUid === "trn_agent")!,
    };
    expect(dispatch!.prepareExecution(work)).toBeUndefined();
    claudeReady = true;
    const prepared = dispatch!.prepareExecution(work);
    expect(prepared?.agentSession.harnessRef).toBe("anthropic.claude-code");
    expect(prepared?.authority?.process?.executableRefs).toEqual(["anthropic.claude-code"]);
    claudeReady = false;
    expect(dispatch!.prepareExecution(work)).toBeUndefined();
    await runtime.stop();
  });

  test("rejects activation that does not match the durable identity", () => {
    const events: string[] = [];
    const options = runtimeOptions(events);
    expect(() => createNativeConversationRuntime({
      ...options,
      hostedCodex: {
        identity: { ...hostedIdentity(), agentUid: "agt_018f0e7e2a0b70008000000000000009" },
        activation: activation(),
        workspacePath: "/private/tmp",
      },
    })).toThrow("does not match the durable identity");
  });

  test("starts once, binds after hosted recovery, and stops listener-first", async () => {
    const events: string[] = [];
    const runtime = createNativeConversationRuntime(runtimeOptions(events));
    const first = runtime.start();
    expect(runtime.start()).toBe(first);
    expect(await first).toEqual({ port: 43001 });
    expect(events.slice(0, 3)).toEqual([
      "serve.begin",
      "hosted.start",
      "listener.bound",
    ]);
    const stop = runtime.stop();
    expect(runtime.stop()).toBe(stop);
    await stop;
    expect(events.slice(-4)).toEqual([
      "listener.stop",
      "hosted.stop",
      "repository.close",
      "uid.close",
    ]);
  });

  test("initial stop closes resources exactly once and forbids restart", async () => {
    const events: string[] = [];
    const runtime = createNativeConversationRuntime(runtimeOptions(events));
    await runtime.stop();
    await runtime.stop();
    expect(events).toEqual(["repository.close", "uid.close"]);
    await expect(runtime.start()).rejects.toThrow("no longer restartable");
  });

  test("failed startup is terminal and does not double-close on stop", async () => {
    const events: string[] = [];
    const runtime = createNativeConversationRuntime(runtimeOptions(events, true));
    await expect(runtime.start()).rejects.toThrow("serve failed");
    await runtime.stop();
    expect(events).toEqual([
      "serve.begin",
      "hosted.start",
      "hosted.stop",
      "repository.close",
      "uid.close",
    ]);
    await expect(runtime.start()).rejects.toThrow("no longer restartable");
  });

  test("listener stop failure still closes owned durable resources", async () => {
    const events: string[] = [];
    const runtime = createNativeConversationRuntime(runtimeOptions(events, false, true));
    await runtime.start();

    await expect(runtime.stop()).rejects.toThrow("listener stop failed");
    expect(events.slice(-4)).toEqual([
      "listener.stop",
      "hosted.stop",
      "repository.close",
      "uid.close",
    ]);
    await expect(runtime.start()).rejects.toThrow("no longer restartable");
  });

  test("surfaces a post-start hosted runtime failure exactly once", async () => {
    const events: string[] = [];
    let fail: ((error: unknown) => void) | undefined;
    const runtime = createNativeConversationRuntime(runtimeOptions(
      events,
      false,
      false,
      (callback) => { fail = callback; },
    ));
    await runtime.start();
    const failure = runtime.waitForFailure();

    fail?.(new Error("authority expiry owner failed"));

    await expect(waitForNativeConversationTermination(
      new Promise<void>(() => {}),
      runtime,
    )).rejects.toThrow("authority expiry owner failed");
    await expect(failure).rejects.toThrow("authority expiry owner failed");
    await stopNativeConversationAndWithdrawEndpoint(runtime, {
      remove: () => events.push("endpoint.remove"),
    });
    expect(events).toContain("listener.stop");
    expect(events.at(-1)).toBe("endpoint.remove");
  });
});

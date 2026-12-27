import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
import {
  CapabilitySchema,
  LimitsSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  ServerHelloSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";
import {
  composeRecoveredHostRuntime,
  serveRecoveredSpacesWebSocket,
} from "./host-runtime-composition.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
import {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
import {
  createAgentTurnAskRuntime,
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
import {
  openPrepared,
} from "./host-worker-execution-test-support.ts";
import {
  repositoryIdentity,
} from "./host-runtime-composition-helpers.ts";

describe("Host runtime composition", () => {
test("registers fatal listener-close phase before runtime start returns", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    const failure = new Error("expiry failed after start");
    const hostUid = "host_018f0e7e2a0b70008000000000000001";
    const principalUid = "pri_018f0e7e2a0b70008000000000000001";
    const unsignedPrincipalChange = {
      seq: 1,
      hostUid,
      principalUid,
      principal: create(PrincipalSchema, {
        principalUid,
        kind: PrincipalKind.HUMAN,
        displayName: "Local Owner",
        localOwner: true,
      }),
      localOwner: true,
      kind: "created" as const,
      disabledAt: undefined,
      previousDigestSha256: new Uint8Array(32),
      committedAt: new Date("2026-07-16T06:00:00.000Z"),
    };
    const principalHead = repository.applyPrincipalAuthorizationChanges([{
      ...unsignedPrincipalChange,
      rowDigestSha256: principalAuthorizationChangeDigestSha256(
        unsignedPrincipalChange,
      ),
    }])!;
    repository.activatePrincipalAuthorizationMirror(principalHead);
    const trustStore = {
      principalAuthorizationHead: () => principalHead,
      readPrincipalAuthorizationChanges: () => [],
    } as unknown as DurableHostSecurityStore;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      {
        start() { throw new Error("unreachable"); },
        advance() { throw new Error("unreachable"); },
        interrupt() { throw new Error("unreachable"); },
        finish() { throw new Error("unreachable"); },
        abort() { throw new Error("unreachable"); },
      } as WorkerRelay,
      {
        agentTurnAskRuntime: createAgentTurnAskRuntime(
          () => "ask_runtime_window",
        ),
      },
    );
    const principalAuthorizationCoordinator =
      new DurablePrincipalAuthorizationCoordinator(trustStore, repository);
    const wireAskController = new DurableWireAskController(repository);
    wireAskController.recoverPendingDeadlines = () => {
      events.push("wire-deadlines");
      return 0;
    };
    let lifecycle: "STOPPED" | "STARTED" = "STOPPED";
    let beforeStop:
      | ((error: unknown) => void | Promise<void>)
      | undefined;
    let fatalStop = Promise.resolve();
    const runtime = {
      get lifecycle() {
        return lifecycle;
      },
      coordinator,
      async start() {
        events.push("runtime-start");
        lifecycle = "STARTED";
        if (beforeStop === undefined) {
          events.push("runtime-stop");
          lifecycle = "STOPPED";
          fatalStop = Promise.resolve();
          return;
        }
        events.push("fatal-before-stop");
        fatalStop = Promise.resolve(beforeStop(failure)).then(() => {
          events.push("runtime-stop");
          lifecycle = "STOPPED";
        });
      },
      async stop() {
        events.push("runtime-stop-request");
        await fatalStop;
        lifecycle = "STOPPED";
      },
      onRuntimeFailureBeforeStop(
        callback: (error: unknown) => void | Promise<void>,
      ) {
        events.push("prestop-register");
        beforeStop = callback;
        return () => {
          events.push("prestop-unsubscribe");
          if (beforeStop === callback) beforeStop = undefined;
        };
      },
    };

    await expect(serveRecoveredSpacesWebSocket({
      routerConfiguration: {
        serverHello: create(ServerHelloSchema, {
          hostUid,
          hostDisplayName: "Atlas",
          minRevision: 1,
          maxRevision: 1,
          capabilities: [
            create(CapabilitySchema, {
              name: "core.health",
              version: 1,
            }),
          ],
          limits: create(LimitsSchema, {
            maxFrameBytes: 1_048_576,
            pingInterval: create(DurationSchema, { seconds: 30n }),
            handshakeDeadline: create(DurationSchema, { seconds: 10n }),
            maxInflightRequests: 16,
            maxSubscriptions: 16,
          }),
          authSigningAlgorithms: [SigningAlgorithm.ED25519],
          hostSigningKey: create(PublicSigningKeySchema, {
            algorithm: SigningAlgorithm.ED25519,
            publicKey: new Uint8Array(32).fill(0x71),
          }),
        }),
        repository,
        trustStore,
        authorization: {} as HostRouterConfiguration["authorization"],
        challenge: () => new Uint8Array(32).fill(0xa5),
        cursorKey: new Uint8Array(32).fill(0x5c),
        uid: (prefix) => `${prefix}_runtime_window`,
        healthProvider: {
          configuredSubsystems: ["host.store", "host.transport"],
          snapshot: () => [
            { subsystemRef: "host.store", state: HealthState.HEALTHY },
            { subsystemRef: "host.transport", state: HealthState.HEALTHY },
          ],
        },
      } as HostRouterConfiguration,
      hostedAgentRuntime: runtime,
      principalAuthorizationCoordinator,
      wireAskController,
      frameUid: () => "frm_runtime_window",
    } as unknown as Parameters<
      typeof serveRecoveredSpacesWebSocket
    >[0])).rejects.toBe(failure);

    expect(events[0]).toBe("prestop-register");
    expect(events.indexOf("runtime-start")).toBeGreaterThan(
      events.indexOf("prestop-register"),
    );
    expect(events).toContain("wire-deadlines");
    expect(events.indexOf("wire-deadlines")).toBeLessThan(
      events.indexOf("runtime-stop"),
    );
    repository.close();
  });

test("fails closed before recovery when the coordinator owns a different repository", async () => {
    const repository = repositoryIdentity();
    let recoveryStarted = false;

    await expect(composeRecoveredHostRuntime({
      repository,
      recovery: {
        coordinatesRepository: () => false,
        recoverLostAgentTurnAsksBeforePresence: async () => {
          recoveryStarted = true;
          return 0;
        },
        recoverPendingInterruptionsUntilSettled: async () => 0,
      },
      createRouter: () => ({}),
      serve: () => ({}),
    })).rejects.toThrow(
      "Host startup recovery must coordinate the Router repository",
    );

    expect(recoveryStarted).toBe(false);
  });

test("zero-candidate recovery still re-arms interruptions before exposure", async () => {
    const repository = repositoryIdentity();
    const events: string[] = [];

    const result = await composeRecoveredHostRuntime({
      repository,
      recovery: {
        coordinatesRepository: (candidate) => candidate === repository,
        recoverLostAgentTurnAsksBeforePresence: async () => {
          events.push("ask-recovery");
          return 0;
        },
        recoverPendingInterruptionsUntilSettled: async () => {
          events.push("interruption-recovery");
          return 0;
        },
      },
      createRouter: () => {
        events.push("router");
        return "router";
      },
      serve: () => {
        events.push("listener");
        return "listener";
      },
    });

    expect(result.recovery).toEqual({
      recoveredLostAgentTurnAsks: 0,
      recoveredPendingInterruptions: 0,
    });
    expect(events).toEqual([
      "ask-recovery",
      "interruption-recovery",
      "router",
      "listener",
    ]);
  });
});

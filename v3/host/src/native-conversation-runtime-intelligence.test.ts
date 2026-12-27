import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PrincipalKind, PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { createNativeConversationRuntime } from "./native-conversation-runtime.ts";

test("runtime binds Intelligence cancellation to the coordinator delivery entry", async () => {
  let installed: unknown;
  let cancellationDelivery: unknown;
  const repository = {
    askStorageLimits: () => ({
      maxPendingAsksPerSpace: 8,
      maxPendingAsksHostWide: 8,
      maxAskPageSize: 16,
    }),
    findParticipant: () => undefined,
    setIntelligenceAccountingCapSiblingDelivery(delivery: unknown) {
      installed = delivery;
    },
    close: () => {},
  };
  const coordinator = {
    coordinatesRepository: (candidate: unknown) => candidate === repository,
    deliverAccountingCapSiblingSuspension: () => {},
    setIntelligenceCancellationDelivery(delivery: unknown) {
      cancellationDelivery = delivery;
    },
  };
  const participant = create(ParticipantSchema, {
    participantUid: "prt_018f0e7e2a0b70008000000000000003",
    principalUid: "pri_018f0e7e2a0b70008000000000000003",
    agentUid: "agt_018f0e7e2a0b70008000000000000003",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Foundation Models",
  });
  const runtime = createNativeConversationRuntime({
    bridge: {} as never,
    intelligenceBridge: {
      prompt: async () => ({ outcome: "INTERNAL" as const }),
      availability: async () => "PROVIDER_UNAVAILABLE" as const,
    },
    security: {
      observeClosure: () => () => {},
      serverHello: (template: unknown) => template,
      signWithHostIdentity: () => new Uint8Array(64),
    } as never,
    identity: {
      hostUid: "host_018f0e7e2a0b70008000000000000001",
      localOwnerPrincipal: create(PrincipalSchema, {
        principalUid: "pri_018f0e7e2a0b70008000000000000001",
        kind: PrincipalKind.HUMAN,
      }),
    } as never,
    hostedIntelligence: {
      agentUid: participant.agentUid!,
      modelRef: "apple.default",
      participant,
    },
    paths: {
      ledgerPath: "/tmp/ignored-intelligence-ledger",
      uidStatePath: "/tmp/ignored-intelligence-uids",
    },
    factories: {
      repository: () => repository as never,
      uidAllocator: () => ({ mint: () => "ags_test", close: () => {} }) as never,
      hostedAgentRuntime: () => ({
        coordinator,
        onRuntimeFailed: () => () => {},
        start: async () => {},
        stop: async () => {},
      }) as never,
      serve: async () => ({ listener: { stop: async () => {} } }) as never,
    },
  });
  expect(installed).toBe(coordinator.deliverAccountingCapSiblingSuspension);
  expect(cancellationDelivery).toBeFunction();
  await runtime.stop();
});

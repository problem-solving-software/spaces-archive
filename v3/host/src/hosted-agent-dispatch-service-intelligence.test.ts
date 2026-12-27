import { describe, expect, test } from "bun:test";
import { TurnStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { HostedAgentDispatchService } from "./hosted-agent-dispatch-service.ts";
import { coordinatorFor, serviceOptions } from "./hosted-agent-dispatch-service-helpers.ts";
import { InProcessWorkerRelay, openPrepared, drainMicrotasks, waitForCondition } from "./host-worker-execution-test-support.ts";
import { createHostedIntelligenceExecutionPolicy, HOSTED_INTELLIGENCE_HARNESS_REF } from "./hosted-intelligence-execution-policy.ts";

describe("HostedAgentDispatchService Intelligence routing", () => {
  test("routes an Intelligence target before lease issuance", async () => {
    const repository = openPrepared();
    const relay = new InProcessWorkerRelay(async () => { throw new Error("FM target must not reach Worker"); });
    let routed = 0;
    const service = new HostedAgentDispatchService(serviceOptions(repository, coordinatorFor(repository, relay), {
      prepareExecution: () => undefined,
      runIntelligenceTurn: async () => { routed += 1; },
    }));
    try {
      service.start();
      await drainMicrotasks();
      await drainMicrotasks();
      expect(routed).toBe(1);
      expect(repository.snapshot("spc_alpha").turns[0]?.status).toBe(TurnStatus.QUEUED);
    } finally { await service.stop(); repository.close(); }
  });

  test("accepts a prepared Foundation Models execution through dispatch validation", async () => {
    const repository = openPrepared();
    const findParticipant = repository.findParticipant.bind(repository);
    repository.findParticipant = ((participantUid: string) => {
      const participant = findParticipant(participantUid);
      return participant === undefined || participant.principalUid !== undefined
        ? participant
        : { ...participant, principalUid: "pri_agent" };
    }) as typeof repository.findParticipant;
    const observed: string[] = [];
    const failures: unknown[] = [];
    const relay = new InProcessWorkerRelay(async (context) => { observed.push(context.lease.executionLeaseUid); return { text: "ok", finalParts: [] }; });
    const service = new HostedAgentDispatchService(serviceOptions(repository, coordinatorFor(repository, relay), {
      allowedHarnessRefs: [HOSTED_INTELLIGENCE_HARNESS_REF],
      prepareExecution: createHostedIntelligenceExecutionPolicy({
        repository: repository as never,
        agentUid: "agt_agent",
        modelRef: "apple.default",
        allocateUid: () => "ags_fm",
      }),
      onExecutionFailed: (error) => failures.push(error),
    }));
    try {
      service.start();
      await waitForCondition(() => observed.length === 1 || failures.length === 1);
      expect(failures).toEqual([]);
      expect(observed).toHaveLength(1);
    } finally { await service.stop(); repository.close(); }
  });
});

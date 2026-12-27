import { create } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import {
  ContentPartSchema,
  TurnStatus,
  TurnUsageSchema,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { NativeHostIntelligenceBridge } from "./native-host-intelligence-bridge.ts";
import type { HostedAgentDispatchWork } from "./hosted-agent-dispatch-service.ts";
import { createHostedIntelligenceExecutionPolicy } from "./hosted-intelligence-execution-policy.ts";
import { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";
import type { HostWorkerExecutionCoordinator } from "./host-worker-execution-coordinator.ts";

export function bindNativeIntelligenceAccountingCapSiblingDelivery(
  repository: DurableSpaceLedgerRepository,
  coordinator: Pick<
    HostWorkerExecutionCoordinator,
    "coordinatesRepository" | "deliverAccountingCapSiblingSuspension" |
      "setIntelligenceCancellationDelivery"
  >,
  runningTurns?: Map<string, HostedIntelligenceTurnRunner>,
): HostWorkerExecutionCoordinator["deliverAccountingCapSiblingSuspension"] {
  if (!coordinator.coordinatesRepository(repository)) {
    throw new Error(
      "Intelligence delivery coordinator owns another repository",
    );
  }
  const delivery = coordinator.deliverAccountingCapSiblingSuspension;
  coordinator.setIntelligenceCancellationDelivery((turnUid, reasonRef) => {
    cancelRunningNativeIntelligenceTurn(turnUid, runningTurns, reasonRef);
  });
  repository.setIntelligenceAccountingCapSiblingDelivery(delivery);
  return delivery;
}

export function cancelRunningNativeIntelligenceTurn(
  turnUid: string,
  registry?: Map<string, HostedIntelligenceTurnRunner>,
  reasonRef: "interrupted" | "accounting_cap_exceeded" | "budget_replanned" =
    "interrupted",
): boolean {
  const runner = registry?.get(turnUid);
  if (runner === undefined) return false;
  if (reasonRef === "interrupted") runner.interrupt();
  else runner.cancelForAccounting(reasonRef);
  return true;
}

export function createNativeIntelligenceComposition(input: {
  readonly repository: DurableSpaceLedgerRepository;
  readonly agentUid: string;
  readonly modelRef: string;
  readonly bridge: Pick<NativeHostIntelligenceBridge, "prompt">;
  readonly allocateUid: () => string;
  readonly now: () => Date;
  readonly runningTurns?: Map<string, HostedIntelligenceTurnRunner>;
}): ((work: HostedAgentDispatchWork) => void | Promise<void>) {
  const runningTurns = input.runningTurns ?? new Map<string, HostedIntelligenceTurnRunner>();
  const policy = createHostedIntelligenceExecutionPolicy({
    repository: {
      findParticipant: (participantUid) => {
        const participant = input.repository.findParticipant(participantUid);
        return participant === undefined ? undefined : {
          kind: participant.kind,
          ...(participant.agentUid === undefined ? {} : { agentUid: participant.agentUid }),
          displayName: participant.displayName,
        };
      },
      listPriorTurns: (inputTurn) => input.repository.snapshot(inputTurn.spaceUid).turns
        .filter((turn) => turn.threadUid === inputTurn.threadUid && turn.turnUid !== inputTurn.turnUid && compareTurnOrder(turn, inputTurn) < 0),
    },
    agentUid: input.agentUid,
    modelRef: input.modelRef,
    allocateUid: input.allocateUid,
    now: input.now,
  });
  const hostGeneration = input.repository.hostGeneration;
  return (work) => {
    const prepared = policy(work);
    if (prepared === undefined) return;
    let started = false;
    let pendingPart: MessageShape<typeof ContentPartSchema> | undefined;
    const runner = new HostedIntelligenceTurnRunner({
      bridge: input.bridge,
      ledger: {
        started: () => {
          input.repository.startIntelligenceAgentTurn(prepared.agentSession, work.targetTurn.turnUid, prepared.materializedContext, hostGeneration, input.now());
          started = true;
        },
        part: (text) => {
          pendingPart = create(ContentPartSchema, { part: { case: "text", value: { text } } });
        },
        completed: (usage) => {
          if (!started || pendingPart === undefined) throw new Error("Intelligence completion missing part");
          input.repository.completeIntelligenceAgentTurn(work.targetTurn.turnUid, hostGeneration, pendingPart, usage === undefined ? undefined : create(TurnUsageSchema, { promptTokenCount: usage.inputTokens, completionTokenCount: usage.outputTokens }), input.now());
        },
        failed: (reason) => {
          if (!started) return;
          const cancelled = reason === "interrupted" || reason === "superseded" ||
            reason === "restart" || reason === "accounting_cap_exceeded" ||
            reason === "budget_replanned";
          const code = cancelled ? ErrorCode.CANCELLED : reason === "UNAVAILABLE" ? ErrorCode.UNAVAILABLE : reason === "RESOURCE_EXHAUSTED" ? ErrorCode.RESOURCE_EXHAUSTED : reason === "DEADLINE_EXCEEDED" ? ErrorCode.DEADLINE_EXCEEDED : ErrorCode.INTERNAL;
          input.repository.failIntelligenceAgentTurn(work.targetTurn.turnUid, hostGeneration, create(ErrorSchema, { code, message: reason, retryable: reason === "UNAVAILABLE" }), cancelled ? TurnStatus.CANCELLED : TurnStatus.FAILED, input.now());
        },
      },
    });
    const prompt = prepared.contextManifestPromptText;
    if (prompt === undefined) {
      runnerFailureForNonText(input.repository, prepared, work, hostGeneration, input.now);
      return Promise.resolve();
    }
    const runningTurnUid = work.targetTurn.turnUid;
    runningTurns.set(runningTurnUid, runner);
    return runner.run({ turnUid: runningTurnUid, modelRef: prepared.agentSession.modelRef, prompt }).finally(() => {
      if (runningTurns.get(runningTurnUid) === runner) runningTurns.delete(runningTurnUid);
    });
  };
}

function compareTurnOrder(left: Turn, right: Turn): number {
  const leftSeconds = left.createdAt?.seconds ?? 0n;
  const rightSeconds = right.createdAt?.seconds ?? 0n;
  if (leftSeconds !== rightSeconds) return leftSeconds < rightSeconds ? -1 : 1;
  const leftNanos = left.createdAt?.nanos ?? 0;
  const rightNanos = right.createdAt?.nanos ?? 0;
  if (leftNanos !== rightNanos) return leftNanos - rightNanos;
  return left.turnUid.localeCompare(right.turnUid);
}

function runnerFailureForNonText(
  repository: DurableSpaceLedgerRepository,
  prepared: NonNullable<ReturnType<ReturnType<typeof createHostedIntelligenceExecutionPolicy>>>,
  work: HostedAgentDispatchWork,
  hostGeneration: bigint,
  now: () => Date,
): void {
  repository.startIntelligenceAgentTurn(prepared.agentSession, work.targetTurn.turnUid, prepared.materializedContext, hostGeneration, now());
  repository.failIntelligenceAgentTurn(work.targetTurn.turnUid, hostGeneration, create(ErrorSchema, { code: ErrorCode.INVALID_ARGUMENT, message: "Intelligence prompt must be text" }), TurnStatus.FAILED, now());
}

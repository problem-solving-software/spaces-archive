import { clone, create } from "@bufbuild/protobuf";
import {
  DispatchSchema,
  DispatchTargetSchema,
  DispatchUsageCapsSchema,
  TurnSchema,
  TurnStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateDispatchRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { createHash, sign } from "node:crypto";
import {
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  dispatchAdmission,
  executionFor,
} from "./durable-budget-admission-helpers.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import {
  concat,
  keyPair,
  SIGNING_DOMAIN,
} from "./host-worker-execution-test-support.ts";

export function twoLanePolicy(fmSibling = false) {
  return {
    revisionSha256: new Uint8Array(32).fill(0x54),
    resolveTarget: ({ participant }: {
      participant: { participantUid: string };
    }) => participant.participantUid === "prt_agent" || fmSibling
      ? {
          harnessRef: "apple.foundation-models",
          providerRef: "apple",
          modelRef: "apple.default",
          finiteReservationCaps: create(UsageCapsSchema, {
            maximumTokenCount: 100n,
          }),
        }
      : {
          harnessRef: "harness.test",
          providerRef: "provider.test",
          modelRef: "model.test",
          finiteReservationCaps: create(UsageCapsSchema, {
            maximumTokenCount: 20n,
          }),
        },
    allocateAggregate: ({ targets }: {
      targets: readonly { participant: { participantUid: string } }[];
    }) => targets.map(({ participant }) => ({
      participantUid: participant.participantUid,
      caps: create(UsageCapsSchema, {
        maximumTokenCount: participant.participantUid === "prt_agent"
          ? 60n
          : 20n,
      }),
    })),
  };
}

export function createTwoLaneDispatch(value: DurableSpaceLedgerRepository): {
  readonly dispatchUid: string;
  readonly inputTurnUid: string;
  readonly intelligenceTurnUid: string;
  readonly siblingTurnUid: string;
} {
  const dispatchUid = "dsp_intelligence_sibling_fence";
  const inputTurnUid = "trn_input_intelligence_sibling_fence";
  const intelligenceTurnUid = "trn_intelligence_sibling_fence";
  const siblingTurnUid = "trn_lease_sibling_fence";
  const admitted = dispatchAdmission(
    dispatchUid,
    inputTurnUid,
    intelligenceTurnUid,
    "cost-admission",
  );
  const event = admitted.append.event.event;
  if (event.case !== "dispatchCreated") throw new Error("invalid fixture");
  const siblingTurn = clone(TurnSchema, event.value.targetTurns[0]!);
  siblingTurn.turnUid = siblingTurnUid;
  siblingTurn.participantUid = "prt_agent_two";
  event.value.targetTurns.push(siblingTurn);
  const dispatch = clone(DispatchSchema, event.value.dispatch!);
  dispatch.targets.push(create(DispatchTargetSchema, {
    participantUid: siblingTurn.participantUid,
    turnUid: siblingTurn.turnUid,
    turnStatus: TurnStatus.QUEUED,
  }));
  dispatch.requestedUsageCaps = create(DispatchUsageCapsSchema, {
    aggregateCaps: create(UsageCapsSchema, { maximumTokenCount: 80n }),
  });
  event.value.dispatch = dispatch;
  admitted.response.dispatch = clone(DispatchSchema, dispatch);
  admitted.request.targetParticipantUids.push(siblingTurn.participantUid);
  admitted.idempotency.requestBytes = canonicalProtoBytes(
    CreateDispatchRequestSchema,
    admitted.request,
  );
  value.createBudgetAdmittedDispatchIdempotent(
    "spc_alpha",
    admitted.append,
    admitted.response,
    admitted.idempotency,
    {
      askUid: transportTestUid("ask", 8_410),
      controllerParticipantUid: "prt_budget_controller",
    },
  );
  return { dispatchUid, inputTurnUid, intelligenceTurnUid, siblingTurnUid };
}

export function createTwoLaneLeaseExecution(
  fixture: ReturnType<typeof createTwoLaneDispatch>,
  executionLeaseUid: string,
) {
  const execution = executionFor(
    fixture.dispatchUid,
    fixture.inputTurnUid,
    fixture.siblingTurnUid,
  );
  execution.lease.executionLeaseUid = executionLeaseUid;
  execution.lease.workerRef = "worker_local";
  execution.lease.agentSessionUid = `ags_${executionLeaseUid}`;
  execution.lease.participantUid = "prt_agent_two";
  execution.lease.principalUid = "prn_agent_two";
  execution.lease.authority!.resources!.maximumTokenCount = 20n;
  execution.lease.authority!.resources!.maximumCost = undefined;
  execution.lease.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(
      ExecutionAuthoritySchema,
      execution.lease.authority!,
    ))
    .digest();
  execution.session.agentSessionUid = execution.lease.agentSessionUid;
  execution.session.agentUid = "agt_two";
  execution.session.participantUid = "prt_agent_two";
  execution.lease.hostSignature = new Uint8Array();
  execution.lease.hostSignature = sign(null, concat(
    SIGNING_DOMAIN,
    canonicalProtoBytes(
      ExecutionLeaseSchema,
      execution.lease,
    ),
  ), keyPair.privateKey);
  return execution;
}

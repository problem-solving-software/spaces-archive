import type { DurableHostSecurityStore } from "./durable-host-security.ts";
import type {
  DurableGrantAskAnswerResult,
  DurableSpaceLedgerRepository,
  DurableWorkActor,
} from "./durable-space-ledger.ts";
import type { AnswerAskRequest } from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type { VerifiedGrantApprovalReceipt } from "./grant-approval.ts";

export interface PrincipalGrantAskAnswerDependencies {
  readonly security: DurableHostSecurityStore;
  readonly ledger: DurableSpaceLedgerRepository;
  readonly withGate: <T>(operation: () => T) => T;
  readonly synchronize: () => void;
}

/**
 * Private, unrouted Grant prompt terminalization seam.
 *
 * Exact ledger replay precedes source reads so a committed response can be
 * recovered even when live approval authority is no longer available. Fresh
 * work synchronizes the Principal source, prepares the answer without writes,
 * verifies any proof in the security store, then commits the ledger while the
 * coordinator gate remains held. The two SQLite transactions never overlap.
 */
export function answerGrantAskIdempotent(
  dependencies: PrincipalGrantAskAnswerDependencies,
  request: AnswerAskRequest,
  actor: DurableWorkActor,
  allocateGrantUid: () => string,
): DurableGrantAskAnswerResult {
  return dependencies.withGate(() => {
    const replay = dependencies.ledger.replayGrantAskAnswerIdempotent(
      request,
      actor.principalUid,
    );
    if (replay !== undefined) return replay;
    dependencies.synchronize();
    const preparation = dependencies.ledger.prepareGrantAskAnswerIdempotent(
      request,
      actor,
      dependencies.ledger.trustedNow(),
    );
    if (preparation.case === "replayed") return preparation.result;
    let verifiedApproval: VerifiedGrantApprovalReceipt | undefined;
    if (
      preparation.case === "pending" &&
      preparation.requiresUserPresence
    ) {
      verifiedApproval = dependencies.security.verifyGrantApproval({
        approval: preparation.approval,
        selectedOptionKey: preparation.selectedOptionKey,
        ...(preparation.effectiveValidForMs === undefined
          ? {}
          : { effectiveValidForMs: preparation.effectiveValidForMs }),
        assertion: preparation.userPresenceAssertion!,
        hostUid: preparation.hostUid,
        clientUid: actor.clientUid!,
        principalUid: actor.principalUid,
        askUid: request.askUid,
        now: dependencies.ledger.trustedNow(),
      });
    }
    const candidateGrantUid =
      preparation.case === "pending" &&
        preparation.requiresCandidateGrantUid
        ? allocateGrantUid()
        : undefined;
    return dependencies.ledger.answerGrantAskIdempotent(
      request,
      candidateGrantUid,
      actor.principalUid,
      actor.participantUid,
      actor.clientUid,
      verifiedApproval,
      dependencies.ledger.trustedNow(),
    );
  });
}

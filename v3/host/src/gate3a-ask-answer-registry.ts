import type {
  AnswerAskRequest,
  AnswerAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  DurableAgentTurnAskAnswerClaim,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import type { HostAskMutationActor } from "./host-router.ts";
import { HostWorkerExecutionError } from "./host-worker-execution-coordinator.ts";

/**
 * The part of a live execution coordinator a public answer needs: whether it
 * holds the Ask's execution slot, and how to finalize it.
 */
export interface Gate3AAskAnswerTarget {
  ownsAgentTurnAsk(askUid: string): boolean;
  answerAsk(
    request: AnswerAskRequest,
    actor: HostAskMutationActor,
    signal: AbortSignal,
  ): AnswerAskResponse | Promise<AnswerAskResponse>;
}

/**
 * Routes a public `AskService.AnswerAsk` for an Agent-Turn Ask to whichever
 * live coordinator owns that Ask's execution slot.
 *
 * Gate 3A installs one hosted agent per execution, so each agent turn builds
 * its own coordinator and the Router would otherwise have no answer runtime at
 * configuration time. This registry is the Router's single stable answer slot;
 * coordinators register while they execute and deregister when they finish.
 *
 * Routing by Ask uid is exact rather than heuristic: an Ask uid is minted once
 * and lives in exactly one coordinator's active-Ask map, so at most one target
 * can claim it. An Ask no live coordinator holds fails closed with the same
 * error a single coordinator raises for an Ask it does not hold, so a restarted
 * Host reports honestly instead of fabricating a resolution.
 */
export class Gate3AAskAnswerRegistry {
  readonly #targets = new Set<Gate3AAskAnswerTarget>();
  #repository: DurableSpaceLedgerRepository | undefined;
  #now: (() => Date) | undefined;

  /** Binds the permanent ledger-backed target used after live ownership ends. */
  bindRepository(repository: DurableSpaceLedgerRepository, now: () => Date): void {
    this.#repository = repository;
    this.#now = now;
  }

  /** Registers a live coordinator; the returned handle deregisters it. */
  register(target: Gate3AAskAnswerTarget): () => void {
    this.#targets.add(target);
    return () => {
      this.#targets.delete(target);
    };
  }

  answerAsk(
    request: AnswerAskRequest,
    actor: HostAskMutationActor,
    signal: AbortSignal,
  ): Promise<AnswerAskResponse> {
    for (const target of this.#targets) {
      if (!target.ownsAgentTurnAsk(request.askUid)) continue;
      return Promise.resolve(target.answerAsk(request, actor, signal));
    }
    const repository = this.#repository;
    const now = this.#now;
    if (repository !== undefined && now !== undefined) {
      const current = repository.findAsk(request.askUid);
      if (
        current !== undefined &&
        current.turnUid !== undefined &&
        current.state !== AskState.PENDING
      ) {
        try {
          const replay: DurableAgentTurnAskAnswerClaim =
            repository.prepareAgentTurnAskAnswer(request, actor, now());
          if (replay.case === "completed") return Promise.resolve(replay.response);
        } catch {
          // A durable replay conflict must never be mistaken for a new answer.
        }
        return Promise.reject(
          new HostWorkerExecutionError("AGENT_TURN_ASK_FINAL_REPLAY_INCONSISTENT"),
        );
      }
    }
    return Promise.reject(
      new HostWorkerExecutionError("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE"),
    );
  }
}

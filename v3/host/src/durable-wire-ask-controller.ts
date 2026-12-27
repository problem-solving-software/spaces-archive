import type {
  AnswerAskRequest,
  AnswerAskResponse,
  CancelAskRequest,
  CancelAskResponse,
  RaiseAskRequest,
  RaiseAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { Ask } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

import type {
  DurableSpaceLedgerRepository,
  DurableWireAskActor,
} from "./durable-space-ledger.ts";
import type {
  HostAskMutationActor,
  HostAskMutationController,
} from "./host-router.ts";

export interface WireAskDeadlineScheduler {
  waitUntil(deadline: Date, signal: AbortSignal): Promise<void>;
}

const defaultScheduler: WireAskDeadlineScheduler = {
  async waitUntil(deadline, signal) {
    while (!signal.aborted) {
      const remaining = deadline.getTime() - Date.now();
      if (remaining <= 0) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          resolve,
          Math.min(remaining, 2_147_483_647),
        );
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(abortError());
        }, { once: true });
      });
    }
    throw abortError();
  },
};

/**
 * Production owner for externally raised FORK_RESUME Asks.
 *
 * Durable storage owns identity, replay, terminal races, and startup expiry.
 * This controller owns only the in-process deadline adoption and delegates
 * ordinary wire answers by the immutable wire-owner journal.
 */
export class DurableWireAskController implements HostAskMutationController {
  readonly #repository: DurableSpaceLedgerRepository;
  readonly #scheduler: WireAskDeadlineScheduler;
  readonly #deadlines = new Map<string, AbortController>();

  constructor(
    repository: DurableSpaceLedgerRepository,
    scheduler: WireAskDeadlineScheduler = defaultScheduler,
  ) {
    this.#repository = repository;
    this.#scheduler = scheduler;
  }

  coordinatesRepository(repository: DurableSpaceLedgerRepository): boolean {
    return repository === this.#repository;
  }

  recoverPendingDeadlines(): number {
    const deadlines = [
      ...this.#repository.listPendingWireAskDeadlines(),
      ...this.#repository.listPendingVoiceRouteAskDeadlines(),
    ];
    for (const deadline of deadlines) {
      this.#adoptDeadline(deadline.askUid, deadline.expiresAt);
    }
    return deadlines.length;
  }

  adoptAskDeadline(ask: Ask): void {
    if (ask.state === AskState.PENDING && ask.expiresAt !== undefined) {
      this.#adoptDeadline(ask.askUid, ask.expiresAt);
    }
  }

  raiseAsk(
    request: RaiseAskRequest,
    actor: HostAskMutationActor,
    allocateAskUid: () => string,
  ): RaiseAskResponse {
    const response = this.#repository.raiseWireAskIdempotent(
      request,
      allocateAskUid,
      durableActor(actor),
    ).response;
    const ask = response.ask;
    if (ask?.state === AskState.PENDING && ask.expiresAt !== undefined) {
      this.#adoptDeadline(ask.askUid, ask.expiresAt);
    }
    return response;
  }

  answerAsk(
    request: AnswerAskRequest,
    actor: HostAskMutationActor,
    signal: AbortSignal,
  ): AnswerAskResponse {
    if (signal.aborted) throw abortError();
    const response = this.#repository.answerWireAskIdempotent(
      request,
      durableActor(actor),
    ).response;
    this.#retireDeadline(request.askUid);
    return response;
  }

  cancelAsk(
    request: CancelAskRequest,
    actor: HostAskMutationActor,
  ): CancelAskResponse {
    const response = this.#repository.cancelWireAskIdempotent(
      request,
      durableActor(actor),
    ).response;
    this.#retireDeadline(request.askUid);
    return response;
  }

  #adoptDeadline(askUid: string, expiresAt: Timestamp): void {
    this.#retireDeadline(askUid);
    const abort = new AbortController();
    this.#deadlines.set(askUid, abort);
    void this.#scheduler.waitUntil(date(expiresAt), abort.signal).then(() => {
      if (abort.signal.aborted) return;
      if (this.#repository.voiceRouteAskOwner(askUid)) {
        this.#repository.expireVoiceRouteAskIfDue(askUid);
      } else {
        this.#repository.expireWireAskIfDue(askUid);
      }
      this.#deadlines.delete(askUid);
    }).catch((error) => {
      if (!(error instanceof Error && error.name === "AbortError")) {
        // Durable expiry remains recoverable on the next startup or request.
        this.#deadlines.delete(askUid);
      }
    });
  }

  #retireDeadline(askUid: string): void {
    this.#deadlines.get(askUid)?.abort();
    this.#deadlines.delete(askUid);
  }
}

function durableActor(actor: HostAskMutationActor): DurableWireAskActor {
  return {
    sessionUid: actor.sessionUid,
    principalUid: actor.principalUid,
    participantUid: actor.participantUid,
    ...(actor.clientUid === undefined ? {} : { clientUid: actor.clientUid }),
  };
}

function date(value: Timestamp): Date {
  const milliseconds =
    Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
  const result = new Date(milliseconds);
  if (!Number.isFinite(result.getTime())) {
    throw new TypeError("wire Ask deadline is invalid");
  }
  return result;
}

function abortError(): Error {
  const error = new Error("wire Ask operation was cancelled");
  error.name = "AbortError";
  return error;
}

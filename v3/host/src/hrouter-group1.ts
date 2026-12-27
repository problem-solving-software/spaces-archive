import type {
  MessageShape,
} from "@bufbuild/protobuf";
import type {
  GrantDecision,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskSchema,
  EvaluateGrantResponse_DenyCause,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  RevokeAutonomySessionRequest,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import type {
  CreateGrantRequest,
  RevokeGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import type {
  AnswerAskRequest,
  AnswerAskResponse,
  CancelAskRequest,
  CancelAskResponse,
  RaiseAskRequest,
  RaiseAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";

import {
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  Principal,
  PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  PrincipalKind,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import type {
  DurableGrantAskAnswerResult,
  DurableGrantExpiryResult,
  DurableGrantCreationOutcome,
  DurableGrantRevocationResult,
  DurableAutonomySessionEndResult,
} from "./durable-space-ledger.ts";

import type {
  BudgetConsumedLeaseSupersessionControl,
} from "./durable-space-ledger.ts";

import {
  compareUtf8,
} from "./host-router-support.ts";

import {
  DurableHostRouter,
  PRESENCE_GRANULARITY_MILLISECONDS,
  PRESENCE_STALE_MILLISECONDS,
  type HostHealthDiagnosticRef,
  type HostHealthSubsystemRef,
  type HostRouterConfiguration,
  type HumanPresenceState,
} from "./hrouter-misc.ts";

export const CORE_ATTENTION = "core.attention";

export const CORE_ATTENTION_VERSION = 1;

export const CORE_ASKS = "core.asks";

export const CORE_ASKS_VERSION = 1;

export const CORE_GRANTS = "core.grants";

export const CORE_GRANTS_VERSION = 1;

export const CORE_MEMORY = "core.memory";

export const CORE_MEMORY_VERSION = 1;

export const CORE_ARTIFACTS = "core.artifacts";

export const CORE_ARTIFACTS_VERSION = 1;

export const CORE_TRANSFER = "core.transfer";

export const CORE_TRANSFER_VERSION = 1;

export const CORE_BUNDLES = "core.bundles";

export const CORE_BUNDLES_VERSION = 1;

export const PROFILE_USAGE = "profile.usage";

export const PROFILE_USAGE_VERSION = 1;

export const PROFILE_WORK = "profile.work";

export const PROFILE_WORK_VERSION = 1;

export const PROFILE_VOICE = "profile.voice";

export const PROFILE_VOICE_VERSION = 1;

export const CORE_BUDGETS = "core.budgets";

export const CORE_BUDGETS_VERSION = 1;

export const TRANSFER_FRAME_OVERHEAD_BYTES = 4_096;

export interface HostHealthReading {
  readonly subsystemRef: HostHealthSubsystemRef;
  readonly state: HealthState;
  readonly diagnosticRef?: HostHealthDiagnosticRef;
}

export interface TrustedPrincipalRecord {
  readonly principal: Principal;
  readonly participant: Participant;
  readonly authenticationKey: PublicSigningKey;
}

export interface GrantRequest {
  readonly principalUid: string;
  readonly participantUid: string;
  readonly capability: string;
  readonly level: GrantLevel;
  readonly scope: { readonly hostWide: true } | { readonly spaceUid: string };
}

export type GrantResult =
  | { readonly allowed: true }
  | {
    readonly allowed: false;
    readonly decision: GrantDecision;
    readonly denyCause: EvaluateGrantResponse_DenyCause;
    readonly askUid?: string;
  };

export interface HostAskMutationActor {
  readonly sessionUid: string;
  readonly principalUid: string;
  readonly participantUid: string;
  readonly clientUid?: string;
}

export interface HostAskAnswerController {
  answerAsk(
    request: AnswerAskRequest,
    actor: HostAskMutationActor,
    signal: AbortSignal,
  ): AnswerAskResponse | Promise<AnswerAskResponse>;
}

export interface HostAskMutationController extends HostAskAnswerController {
  adoptAskDeadline?(ask: MessageShape<typeof AskSchema>): void;
  raiseAsk(
    request: RaiseAskRequest,
    actor: HostAskMutationActor,
    allocateAskUid: () => string,
  ): RaiseAskResponse;
  cancelAsk(
    request: CancelAskRequest,
    actor: HostAskMutationActor,
  ): CancelAskResponse;
}

export interface HostGrantAskAnswerController {
  answerGrantAsk(
    request: AnswerAskRequest,
    actor: HostAskMutationActor,
    allocateGrantUid: () => string,
  ): DurableGrantAskAnswerResult;
}

export interface HostGrantCreationController {
  createGrant(
    request: CreateGrantRequest,
    actor: HostAskMutationActor,
    allocateGrantUid: () => string,
  ): DurableGrantCreationOutcome;
}

export interface HostGrantExpiryController {
  adoptGrantExpiry(result: DurableGrantExpiryResult): void;
  deliverGrantExpiry(
    result: DurableGrantExpiryResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]>;
}

export interface HostGrantRevocationController extends HostGrantExpiryController {
  revokeGrant(
    request: RevokeGrantRequest,
    actor: {
      readonly principalUid: string;
      readonly participantUid: string;
    },
  ): DurableGrantRevocationResult;
  adoptGrantRevocation(result: DurableGrantRevocationResult): void;
  deliverGrantRevocation(
    result: DurableGrantRevocationResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]>;
}

export interface HostAutonomySessionRevocationController {
  endAutonomySession(
    request: RevokeAutonomySessionRequest,
    actorPrincipalUid: string,
    actorParticipantUid: string,
  ): DurableAutonomySessionEndResult;
  adoptAutonomySessionEnd(result: DurableAutonomySessionEndResult): void;
  deliverAutonomySessionEnd(
    result: DurableAutonomySessionEndResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]>;
}

export interface HostPrincipalReadController {
  coordinatesTrustStore(trustStore: unknown): boolean;
  synchronizePrincipalReads(): void;
  bindPrincipalReadFrameAdmission(
    maximumFrameBytes: number,
    maximumCursorToken: string,
  ): void;
  findAuthoritativePrincipal(principalUid: string): Principal | undefined;
  listAuthoritativePrincipalPage(query: {
    readonly kinds: readonly PrincipalKind[];
    readonly states: readonly PrincipalLifecycleState[];
    readonly limit: number;
    readonly afterPrincipalUid?: string;
  }): {
    readonly principals: readonly Principal[];
    readonly nextPrincipalUid?: string;
  };
}

export class HostAskMutationUnavailableError extends Error {
  constructor(message = "Ask mutation runtime is unavailable") {
    super(message);
    this.name = "HostAskMutationUnavailableError";
  }
}

export interface HostBudgetUpdateController {
  budgetConsumedLeaseSupersessionControl(
    executionLeaseUid: string,
  ): BudgetConsumedLeaseSupersessionControl;
  adoptBudgetConsumedLeaseSupersession(executionLeaseUid: string): void;
  interruptBudgetConsumedLeaseSupersession(
    executionLeaseUid: string,
  ): Promise<unknown>;
}

export class HostAttentionCoordinator {
  readonly #repository: DurableSpaceLedgerRepository;
  readonly #presences = new Map<string, HumanPresenceState>();

  constructor(repository: DurableSpaceLedgerRepository) {
    this.#repository = repository;
    // Establish a fresh, durable current-snapshot epoch before subscriptions reopen. This also
    // represents the loss of every process-local presence row across a restart.
    this.#repository.advanceAttentionSequence();
  }

  sequence(): bigint {
    return this.#repository.attentionSequence();
  }

  observe(listener: (sequence: bigint) => void): () => void {
    return this.#repository.observeAttentionChanges(listener);
  }

  report(
    participantUid: string,
    clientUid: string,
    attention: HumanAttention,
    focusedSpaceUid: string | undefined,
    focusedThreadUid: string | undefined,
    now: Date,
  ): boolean {
    const bucket = new Date(
      Math.floor(now.getTime() / PRESENCE_GRANULARITY_MILLISECONDS) *
        PRESENCE_GRANULARITY_MILLISECONDS,
    );
    const key = `${participantUid}\u0000${clientUid}`;
    const next: HumanPresenceState = {
      participantUid,
      clientUid,
      attention,
      reportedAt: bucket,
      lastReportAt: now,
      ...(focusedSpaceUid === undefined ? {} : { focusedSpaceUid }),
      ...(focusedThreadUid === undefined ? {} : { focusedThreadUid }),
    };
    const previous = this.#presences.get(key);
    if (
      previous !== undefined &&
      previous.attention === next.attention &&
      previous.focusedSpaceUid === next.focusedSpaceUid &&
      previous.focusedThreadUid === next.focusedThreadUid &&
      previous.reportedAt.getTime() === next.reportedAt.getTime()
    ) {
      // A same-bucket heartbeat does not change the wire row, but it still refreshes
      // the process-local stale-presence deadline.
      this.#presences.set(key, next);
      return false;
    }
    this.#presences.set(key, next);
    this.#repository.advanceAttentionSequence();
    return true;
  }

  remove(participantUid: string, clientUid: string): boolean {
    if (!this.#presences.delete(`${participantUid}\u0000${clientUid}`)) return false;
    this.#repository.advanceAttentionSequence();
    return true;
  }

  presences(now: Date): readonly HumanPresenceState[] {
    let changed = false;
    for (const [key, presence] of this.#presences) {
      if (
        presence.attention === HumanAttention.ACTIVE &&
        now.getTime() - presence.lastReportAt.getTime() >= PRESENCE_STALE_MILLISECONDS
      ) {
        this.#presences.set(key, {
          ...presence,
          attention: HumanAttention.INACTIVE,
        });
        changed = true;
      }
    }
    if (changed) this.#repository.advanceAttentionSequence();
    return [...this.#presences.values()].sort((left, right) =>
      compareUtf8(left.participantUid, right.participantUid) ||
      compareUtf8(left.clientUid, right.clientUid)
    );
  }
}

export const INCOMPLETE_ASK_RUNTIME_TEST_TOKEN = Symbol(
  "spaceskit.incomplete-ask-runtime-test",
);

export const COMPLETE_ASK_RUNTIME_TOKEN = Symbol(
  "spaceskit.complete-ask-runtime",
);

export const INCOMPLETE_GRANT_RUNTIME_TEST_TOKEN = Symbol(
  "spaceskit.incomplete-grant-runtime-test",
);

export function createIncompleteAskRouterForTesting(
  configuration: HostRouterConfiguration,
): DurableHostRouter {
  return new DurableHostRouter(
    configuration,
    INCOMPLETE_ASK_RUNTIME_TEST_TOKEN as never,
  );
}

export function createIncompleteGrantRouterForTesting(
  configuration: HostRouterConfiguration,
): DurableHostRouter {
  return new DurableHostRouter(
    configuration,
    INCOMPLETE_GRANT_RUNTIME_TEST_TOKEN as never,
  );
}

export const createIncompleteGrantAuditRouterForTesting =
  createIncompleteGrantRouterForTesting;

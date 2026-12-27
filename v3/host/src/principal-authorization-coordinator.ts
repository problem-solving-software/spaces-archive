import type { RevokeExecutionGrantRequest } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { create } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { RevokeGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type { HarnessPermissionPageQuery } from "./harness-permission-page.ts";
import type { CreateExecutionGrantRequest } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import {
  type AuthoritativePrincipalPage,
  type AuthoritativePrincipalPageQuery,
  type ApprovedTrustMutation,
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { GrantDenial } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  type DurableEligibleManualWorkAttemptOutcome,
  type DurableGrantAskAnswerResult,
  type DurableGrantMutationResult,
  type DurableGrantCreationOutcome,
  type DurableWorkActor,
  type GrantPageQuery,
  type GrantAuditPageQuery,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import type { StartWorkItemRequest } from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import type {
  CreateGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  EvaluateGrantRequest,
  EvaluateGrantResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { hasCurrentPrincipalAuthorization } from "./principal-authorization-readiness.ts";
import {
  synchronizePrincipalAuthorizationInsideGate,
} from "./principal-authorization-synchronization.ts";
import type {
  DurableAutonomyListRead,
  DurableAutonomyPointRead,
} from "./durable-autonomy-read.ts";
import type { AutonomySessionPageQuery } from "./dltypes-group1.ts";
import { DurableAutonomyAuthorizationCoordinator } from "./autonomy-authorization-coordinator.ts";
import { answerGrantAskIdempotent as answerGrantAskIdempotentInGate } from "./principal-authorization-grant-ask-answer.ts";

export class PrincipalAuthorizationUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PrincipalAuthorizationUnavailableError";
  }
}

type PrincipalGrantExpiry =
  ReturnType<DurableSpaceLedgerRepository["authorizePrincipalManagementRead"]>["grantExpiry"];
export type PrincipalManagementReadBase = {
  readonly grantExpiry: PrincipalGrantExpiry;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
};
export type PrincipalPointReadOutcome = PrincipalManagementReadBase & (
  | { readonly case: "allowed"; readonly principal: Principal | undefined }
  | { readonly case: "denied"; readonly denial: GrantDenial }
  | { readonly case: "readFailed"; readonly error: unknown }
);
export type PrincipalListReadOutcome = PrincipalManagementReadBase & (
  | { readonly case: "allowed"; readonly page: AuthoritativePrincipalPage }
  | { readonly case: "denied"; readonly denial: GrantDenial }
  | { readonly case: "readFailed"; readonly error: unknown }
);

/**
 * Sole composition seam between the security source database and the ledger mirror.
 *
 * Lock order is coordinator gate -> security transaction -> ledger transaction. The two SQLite
 * transactions never overlap. A failure after a source mutation latches this instance unavailable;
 * a newly constructed coordinator can recover by replaying the durable source feed.
 */

export class DurablePrincipalAuthorizationCoordinator {
  readonly #security: DurableHostSecurityStore;
  readonly #ledger: DurableSpaceLedgerRepository;
  #busy = false;
  #latchedUnavailable = false;
  readonly #autonomy: DurableAutonomyAuthorizationCoordinator;

  constructor(
    security: DurableHostSecurityStore,
    ledger: DurableSpaceLedgerRepository,
  ) {
    this.#security = security;
    this.#ledger = ledger;
    this.#autonomy = new DurableAutonomyAuthorizationCoordinator(
      ledger,
      <T>(operation: () => T) => {
        this.#enter();
        try { return operation(); } finally { this.#busy = false; }
      },
      () => this.#synchronizeInsideGate(),
    );
  }

  ready(): boolean {
    return !this.#latchedUnavailable &&
      !this.#busy &&
      this.#ledger.principalAuthorizationReady();
  }

  coordinatesRepository(repository: DurableSpaceLedgerRepository): boolean {
    return repository === this.#ledger;
  }

  coordinatesTrustStore(trustStore: unknown): boolean {
    return trustStore === this.#security;
  }

  synchronizePrincipalReads(): void {
    this.synchronize();
  }

  findAuthoritativePrincipal(principalUid: string): Principal | undefined {
    return this.#security.findPrincipal(principalUid);
  }

  listAuthoritativePrincipalPage(
    query: AuthoritativePrincipalPageQuery,
  ): AuthoritativePrincipalPage {
    return this.#security.listPrincipalPage(query);
  }

  bindPrincipalReadFrameAdmission(
    maximumFrameBytes: number,
    maximumCursorToken: string,
  ): void {
    this.#security.bindPrincipalReadFrameAdmission(
      maximumFrameBytes,
      maximumCursorToken,
    );
  }

  coordinatesReadyHost(hostUid: string): boolean {
    if (!this.ready()) return false;
    const sourceHead = this.#security.principalAuthorizationHead();
    const mirrorHead = this.#ledger.principalAuthorizationMirrorHead();
    return sourceHead !== undefined &&
      mirrorHead !== undefined &&
      sourceHead.hostUid === hostUid &&
      mirrorHead.hostUid === hostUid &&
      sourceHead.lastSeq === mirrorHead.lastSeq &&
      digestEqual(
        sourceHead.lastDigestSha256,
        mirrorHead.lastDigestSha256,
      );
  }

  synchronize(): void {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
    } catch (error) {
      this.#latchedUnavailable = true;
      this.#ledger.invalidatePrincipalAuthorizationReadiness();
      throw unavailable("Principal authorization synchronization failed", error);
    } finally {
      this.#busy = false;
    }
  }

  disablePrincipal(
    principalUid: string,
    authorization: ApprovedTrustMutation,
  ): void {
    this.#enter();
    this.#ledger.invalidatePrincipalAuthorizationReadiness();
    let sourceError: unknown;
    try {
      try {
        this.#security.disablePrincipal(principalUid, authorization);
      } catch (error) {
        sourceError = error;
      }
      this.#synchronizeInsideGate();
      if (sourceError !== undefined) throw sourceError;
    } catch (error) {
      if (sourceError === undefined || error !== sourceError) {
        this.#latchedUnavailable = true;
        this.#ledger.invalidatePrincipalAuthorizationReadiness();
        throw unavailable(
          "Principal authorization mutation committed without a usable mirror",
          error,
        );
      }
      throw sourceError;
    } finally {
      this.#busy = false;
    }
  }

  beginEligibleManualWorkAttemptIdempotent(
    request: StartWorkItemRequest,
    workAttemptUid: string,
    actor: DurableWorkActor,
  ): DurableEligibleManualWorkAttemptOutcome {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.beginEligibleManualWorkAttemptIdempotent(
        request,
        workAttemptUid,
        actor,
      );
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Private, unrouted prompt-raise seam. Principal source synchronization is
   * identical to ordinary Work admission; runtime activation remains fenced.
   */
  beginPromptableManualWorkAttemptIdempotent(
    request: StartWorkItemRequest,
    workAttemptUid: string,
    candidateAskUid: string,
    challengeNonce: Uint8Array,
    actor: DurableWorkActor,
  ): DurableEligibleManualWorkAttemptOutcome {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.beginPromptableManualWorkAttemptIdempotent(
        request,
        workAttemptUid,
        candidateAskUid,
        challengeNonce,
        actor,
      );
    } finally {
      this.#busy = false;
    }
  }

  createGrantIdempotent(
    request: CreateGrantRequest,
    candidateGrantUid: string,
    actor: DurableWorkActor,
  ): DurableGrantMutationResult {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.createGrantIdempotent(
        request,
        candidateGrantUid,
        actor,
      );
    } finally {
      this.#busy = false;
    }
  }

  /** Private, non-wire Grant preflight under the source/mirror synchronization gate. */
  evaluateGrantDryRun(request: EvaluateGrantRequest): EvaluateGrantResponse {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.evaluateGrantDryRun(request);
    } finally {
      this.#busy = false;
    }
  }

  /** Private caller/target preflight; does not implement enforcement side effects. */
  evaluateGrantAdmission(
    request: EvaluateGrantRequest,
    actor: { readonly principalUid: string; readonly participantUid: string },
  ): ReturnType<DurableSpaceLedgerRepository["evaluateGrantAdmission"]> {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.evaluateGrantAdmission(request, actor);
    } finally {
      this.#busy = false;
    }
  }

  /** Public dry-run: mirror maintenance belongs to synchronization, never this RPC. */
  evaluateGrantReadOnly(
    request: EvaluateGrantRequest,
    actor: { readonly principalUid: string; readonly participantUid: string },
  ): ReturnType<DurableSpaceLedgerRepository["evaluateGrantAdmission"]> {
    this.#enter();
    try {
      if (!hasCurrentPrincipalAuthorization(this.#security, this.#ledger)) {
        throw new PrincipalAuthorizationUnavailableError("Principal mirror requires synchronization");
      }
      const result = this.#ledger.evaluateGrantAdmission(request, actor);
      if (!hasCurrentPrincipalAuthorization(this.#security, this.#ledger)) {
        throw new PrincipalAuthorizationUnavailableError("Principal source changed during dry-run");
      }
      return result;
    } catch (error) {
      throw unavailable("Read-only Principal authorization failed", error);
    } finally {
      this.#busy = false;
    }
  }

  getGrant(grantUid: string, actor: DurableWorkActor): ReturnType<DurableSpaceLedgerRepository["getGrantEnforced"]> {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.getGrantEnforced(grantUid, actor);
    } finally {
      this.#busy = false;
    }
  }

  getPrincipalEnforced(
    principalUid: string,
    actor: DurableWorkActor,
  ): PrincipalPointReadOutcome {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      const authorization = this.#ledger.authorizePrincipalManagementRead(actor);
      if (authorization.case === "denied") return authorization;
      try {
        return {
          ...authorization,
          case: "allowed" as const,
          principal: this.#security.findPrincipal(principalUid),
        };
      } catch (error) {
        return { ...authorization, case: "readFailed" as const, error };
      }
    } finally { this.#busy = false; }
  }

  listPrincipalsEnforced(
    query: AuthoritativePrincipalPageQuery,
    actor: DurableWorkActor,
  ): PrincipalListReadOutcome {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      const authorization = this.#ledger.authorizePrincipalManagementRead(actor);
      if (authorization.case === "denied") return authorization;
      try {
        return {
          ...authorization,
          case: "allowed" as const,
          page: this.#security.listPrincipalPage(query),
        };
      } catch (error) {
        return { ...authorization, case: "readFailed" as const, error };
      }
    } finally { this.#busy = false; }
  }

  getAutonomySessionEnforced(
    autonomySessionUid: string,
    actor: DurableWorkActor,
  ): DurableAutonomyPointRead {
    return this.#autonomy.getAutonomySessionEnforced(autonomySessionUid, actor);
  }

  listAutonomySessionsEnforced(
    query: AutonomySessionPageQuery,
    actor: DurableWorkActor,
  ): DurableAutonomyListRead {
    return this.#autonomy.listAutonomySessionsEnforced(query, actor);
  }

  authorizeGrantAuditSubscription(
    actor: DurableWorkActor,
  ): ReturnType<DurableSpaceLedgerRepository["authorizePrincipalManagementRead"]> {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.authorizePrincipalManagementRead(actor);
    } finally {
      this.#busy = false;
    }
  }

  listGrants(
    query: GrantPageQuery,
    actor: DurableWorkActor,
  ): ReturnType<DurableSpaceLedgerRepository["listGrantsEnforced"]> {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.listGrantsEnforced(query, actor);
    } finally {
      this.#busy = false;
    }
  }

  listGrantAudit(query: GrantAuditPageQuery, actor: DurableWorkActor): ReturnType<DurableSpaceLedgerRepository["listGrantAuditEnforced"]> {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.listGrantAuditEnforced(query, actor);
    } finally {
      this.#busy = false;
    }
  }

  assertHarnessPermissionAuthority(): void {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      const identity = this.#security.identity();
      this.#ledger.harnessPermissions().assertAuthority({ principalUid: identity.localOwnerPrincipal.principalUid, participantUid: identity.localOwnerParticipant.participantUid });
    } finally { this.#busy = false; }
  }

  getExecutionGrant(grantUid: string, actor: DurableWorkActor) {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.harnessPermissions().get(grantUid, actor);
    } finally { this.#busy = false; }
  }

  listExecutionGrants(query: HarnessPermissionPageQuery, actor: DurableWorkActor) {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.harnessPermissions().list(query, actor);
    } finally { this.#busy = false; }
  }

  revokeExecutionGrant(request: RevokeExecutionGrantRequest, actor: DurableWorkActor, forceAt: Timestamp, at?: Date) {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.revokeGrantIdempotent(create(RevokeGrantRequestSchema, { grantUid: request.grantUid, idempotencyKey: request.idempotencyKey }), actor, forceAt, at, "harness");
    } finally { this.#busy = false; }
  }

  createExecutionGrant(request: CreateExecutionGrantRequest, actor: DurableWorkActor, allocate: () => string) {
    this.#enter();
    try {
      this.#synchronizeInsideGate();
      return this.#ledger.harnessPermissions().create(request, actor, allocate);
    } finally { this.#busy = false; }
  }

  createGrant(
    request: CreateGrantRequest,
    actor: DurableWorkActor,
    allocateGrantUid: () => string,
  ): DurableGrantCreationOutcome {
    this.#enter();
    try {
      const replay = this.#ledger.replayCreateGrantEnforcement(
        request,
        actor,
      );
      if (replay !== undefined) return replay;
      this.#synchronizeInsideGate();
      return this.#ledger.createGrantEnforced(
        request,
        allocateGrantUid,
        actor,
      );
    } finally {
      this.#busy = false;
    }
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
  answerGrantAskIdempotent(
    request: AnswerAskRequest,
    actor: DurableWorkActor,
    allocateGrantUid: () => string,
  ): DurableGrantAskAnswerResult {
    return answerGrantAskIdempotentInGate({
      security: this.#security,
      ledger: this.#ledger,
      withGate: <T>(operation: () => T) => {
        this.#enter();
        try { return operation(); } finally { this.#busy = false; }
      },
      synchronize: () => this.#synchronizeInsideGate(),
    }, request, actor, allocateGrantUid);
  }

  /**
   * Narrow production Router adapter. The coordinator remains the sole owner
   * of replay, Principal-source synchronization, proof verification, lazy
   * Grant allocation, and final ledger arbitration.
   */
  answerGrantAsk(
    request: AnswerAskRequest,
    actor: DurableWorkActor,
    allocateGrantUid: () => string,
  ): DurableGrantAskAnswerResult {
    return this.answerGrantAskIdempotent(
      request,
      actor,
      allocateGrantUid,
    );
  }

  assertReady(): void {
    if (!this.ready()) {
      throw new PrincipalAuthorizationUnavailableError(
        "Principal authorization is unavailable",
      );
    }
  }

  #enter(): void {
    if (this.#latchedUnavailable) {
      throw new PrincipalAuthorizationUnavailableError(
        "Principal authorization is latched unavailable until restart",
      );
    }
    if (this.#busy) {
      throw new PrincipalAuthorizationUnavailableError(
        "Principal authorization coordinator is already mutating",
      );
    }
    this.#busy = true;
  }

  #synchronizeInsideGate(): void {
    synchronizePrincipalAuthorizationInsideGate(this.#security, this.#ledger);
  }
}

function digestEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

function unavailable(message: string, cause: unknown) {
  return cause instanceof PrincipalAuthorizationUnavailableError
    ? cause
    : new PrincipalAuthorizationUnavailableError(message, { cause });
}

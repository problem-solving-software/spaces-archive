import { create, toBinary } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type {
  CreateBridgeRequest,
  DeleteBridgeRequest,
  ListBridgesRequest,
  PauseBridgeRequest,
  ResumeBridgeRequest,
  UpdateBridgeRequest,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  CreateBridgeRequestSchema,
  CreateBridgeResponseSchema,
  DeleteBridgeRequestSchema,
  DeleteBridgeResponseSchema,
  ListBridgesResponseSchema,
  PauseBridgeRequestSchema,
  PauseBridgeResponseSchema,
  ResumeBridgeRequestSchema,
  ResumeBridgeResponseSchema,
  UpdateBridgeRequestSchema,
  UpdateBridgeResponseSchema,
  type BridgeDraft,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import type { Bridge } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { BridgeSchema, BridgeState } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { ExecutionLeaseState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { BridgeServiceBase } from "./bridge-service-base.ts";
import {
  type BridgeActor,
  BridgeTransitionError,
  BridgeValidationError,
  type StoredBridgeRow,
} from "./bridge-service-contracts.ts";
import {
  bridgeCreatedEvent,
  bridgeUpdatedEvent,
  cloneStream,
  decodeBridge,
  decodeListCursor,
  encodeListCursor,
  initialAcknowledgedSequence,
  requireDraft,
  requireIdempotencyKey,
  requireUid,
  sameStream,
  timestampRequiredDate,
  validateActor,
  validateDestination,
  validateFilter,
  validateStoredBridge,
} from "./bridge-service-support.ts";

const CREATE_METHOD = "spaces.v1.WorkService.CreateBridge";
const UPDATE_METHOD = "spaces.v1.WorkService.UpdateBridge";
const PAUSE_METHOD = "spaces.v1.WorkService.PauseBridge";
const RESUME_METHOD = "spaces.v1.WorkService.ResumeBridge";
const DELETE_METHOD = "spaces.v1.WorkService.DeleteBridge";

export class BridgeConfigurationService extends BridgeServiceBase {
  createBridge(
    actor: BridgeActor,
    request: CreateBridgeRequest,
  ): MessageShape<typeof CreateBridgeResponseSchema> {
    validateActor(actor);
    requireIdempotencyKey(request.idempotencyKey);
    const requestBytes = toBinary(CreateBridgeRequestSchema, request);
    const transaction = this.database.transaction(() => {
      const replay = this.replay(
        actor.principalUid,
        CREATE_METHOD,
        "",
        request.idempotencyKey,
        requestBytes,
        CreateBridgeResponseSchema,
      );
      if (replay !== undefined) return replay;
      const draft = requireDraft(request.bridge);
      this.authority.authorize("write", { actor, draft });
      this.authority.authorize("sourceRead", { actor, draft });
      const execution = this.#validateDraft(draft, actor);
      const boundary = this.source.boundary(
        draft.source!,
        execution.principalUid,
      );
      const acknowledgedSeq = initialAcknowledgedSequence(request.startAfterSeq, boundary);
      const count = this.database.query(
        "SELECT COUNT(*) AS count FROM bridge_records WHERE space_uid = ? AND state != ?",
      ).get(draft.spaceUid, BridgeState.TOMBSTONED) as { count: number };
      if (count.count >= this.serviceLimits.maxBridgesPerSpace) {
        throw new BridgeValidationError("max_bridges_per_space");
      }
      const now = this.clock();
      const bridge = create(BridgeSchema, {
        bridgeUid: this.allocateBridgeUid(),
        spaceUid: draft.spaceUid,
        name: draft.name,
        source: cloneStream(draft.source!),
        filter: draft.filter,
        destination: draft.destination,
        state: BridgeState.ACTIVE,
        ...(acknowledgedSeq === undefined ? {} : { acknowledgedSeq }),
        createdByPrincipalUid: actor.principalUid,
        createdByParticipantUid: actor.participantUid,
        ...(actor.clientUid === undefined ? {} : { createdByClientUid: actor.clientUid }),
        autonomySessionUid: draft.autonomySessionUid,
        createdAt: timestampFromDate(now),
        updatedAt: timestampFromDate(now),
        revisionCount: 1n,
        executionPrincipalUid: execution.principalUid,
        executionParticipantUid: execution.participantUid,
      });
      validateStoredBridge(bridge);
      this.insertBridge(bridge);
      this.queueLifecycleEvent(
        `bridge-created/${bridge.bridgeUid}/${bridge.revisionCount}`,
        bridge.spaceUid,
        bridgeCreatedEvent(bridge, actor),
        actor.participantUid,
        now,
      );
      const response = create(CreateBridgeResponseSchema, { bridge });
      this.recordReplay(
        actor.principalUid,
        CREATE_METHOD,
        "",
        request.idempotencyKey,
        requestBytes,
        CreateBridgeResponseSchema,
        response,
      );
      return response;
    });
    const response = transaction.immediate();
    this.flushLifecycleOutbox();
    this.notify(response.bridge!.bridgeUid);
    return response;
  }

  getBridge(actor: BridgeActor, bridgeUid: string): Bridge {
    validateActor(actor);
    const bridge = this.requiredBridge(bridgeUid);
    this.authority.authorize("read", { actor, bridge });
    return bridge;
  }

  listBridges(
    actor: BridgeActor,
    request: ListBridgesRequest,
  ): MessageShape<typeof ListBridgesResponseSchema> {
    validateActor(actor);
    requireUid(request.spaceUid, "spc", "space_uid");
    this.authority.authorize("read", { actor });
    const limit = request.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.serviceLimits.maxPageSize) {
      throw new BridgeValidationError("limit");
    }
    const after = request.cursor === undefined
      ? undefined
      : decodeListCursor(this.cursorKey, request.cursor, actor.principalUid, request.spaceUid);
    const rows = this.database.query(
      `SELECT message FROM bridge_records
       WHERE space_uid = ? AND bridge_uid > ?
       ORDER BY bridge_uid LIMIT ?`,
    ).all(request.spaceUid, after ?? "", limit + 1) as StoredBridgeRow[];
    const bridges = rows.slice(0, limit).map(decodeBridge);
    return create(ListBridgesResponseSchema, {
      bridges,
      ...(rows.length <= limit || bridges.length === 0
        ? {}
        : {
          nextCursor: encodeListCursor(
            this.cursorKey,
            actor.principalUid,
            request.spaceUid,
            bridges.at(-1)!.bridgeUid,
          ),
        }),
    });
  }

  updateBridge(actor: BridgeActor, request: UpdateBridgeRequest) {
    let prepared: {
      readonly draft: BridgeDraft;
      readonly execution: { readonly principalUid: string; readonly participantUid: string };
    } | undefined;
    return this.#mutate(
      actor,
      request.bridgeUid,
      request.idempotencyKey,
      request.expectedRevisionCount,
      UPDATE_METHOD,
      UpdateBridgeRequestSchema,
      request,
      UpdateBridgeResponseSchema,
      () => {
        const draft = requireDraft(request.bridge);
        prepared = { draft, execution: this.#validateDraft(draft, actor) };
      },
      (current) => {
        const { draft, execution } = prepared!;
        if (current.spaceUid !== draft.spaceUid) {
          throw new BridgeTransitionError("space_immutable");
        }
        if (!sameStream(current.source, draft.source)) {
          throw new BridgeTransitionError("source_immutable");
        }
        this.authority.authorize("sourceRead", { actor, bridge: current, draft });
        const autonomyChanged = current.autonomySessionUid !== draft.autonomySessionUid;
        return create(BridgeSchema, {
          ...current,
          name: draft.name,
          filter: draft.filter,
          destination: draft.destination,
          autonomySessionUid: draft.autonomySessionUid,
          executionPrincipalUid: execution.principalUid,
          executionParticipantUid: execution.participantUid,
          consecutiveFailureCount: 0,
          retryNotBeforeAt: undefined,
          priorAutonomySessionUids: autonomyChanged
            ? [...current.priorAutonomySessionUids, current.autonomySessionUid!]
            : current.priorAutonomySessionUids,
          updatedAt: timestampFromDate(this.clock()),
          revisionCount: current.revisionCount + 1n,
        });
      },
      (bridge) => create(UpdateBridgeResponseSchema, { bridge }),
    );
  }

  pauseBridge(actor: BridgeActor, request: PauseBridgeRequest) {
    return this.#stateMutation(
      actor,
      request,
      PAUSE_METHOD,
      PauseBridgeRequestSchema,
      PauseBridgeResponseSchema,
      BridgeState.PAUSED,
      [BridgeState.ACTIVE, BridgeState.DEGRADED],
    );
  }

  resumeBridge(actor: BridgeActor, request: ResumeBridgeRequest) {
    return this.#stateMutation(
      actor,
      request,
      RESUME_METHOD,
      ResumeBridgeRequestSchema,
      ResumeBridgeResponseSchema,
      BridgeState.ACTIVE,
      [BridgeState.PAUSED],
    );
  }

  deleteBridge(actor: BridgeActor, request: DeleteBridgeRequest) {
    return this.#stateMutation(
      actor,
      request,
      DELETE_METHOD,
      DeleteBridgeRequestSchema,
      DeleteBridgeResponseSchema,
      BridgeState.TOMBSTONED,
      [BridgeState.ACTIVE, BridgeState.PAUSED, BridgeState.DEGRADED],
    );
  }

  #stateMutation<
    Request extends { bridgeUid: string; idempotencyKey: string; expectedRevisionCount: bigint },
    RequestSchema extends Parameters<typeof toBinary>[0],
    ResponseSchema extends Parameters<typeof create>[0],
  >(
    actor: BridgeActor,
    request: Request,
    method: string,
    requestSchema: RequestSchema,
    responseSchema: ResponseSchema,
    targetState: BridgeState,
    permitted: readonly BridgeState[],
  ): MessageShape<ResponseSchema> {
    return this.#mutate(
      actor,
      request.bridgeUid,
      request.idempotencyKey,
      request.expectedRevisionCount,
      method,
      requestSchema,
      request,
      responseSchema,
      undefined,
      (current) => {
        if (!permitted.includes(current.state)) {
          throw new BridgeTransitionError("state");
        }
        if (targetState === BridgeState.ACTIVE) {
          this.authority.requireActiveAutonomy(current.autonomySessionUid!);
          this.authority.authorize("sourceRead", { actor, bridge: current });
        }
        return create(BridgeSchema, {
          ...current,
          state: targetState,
          updatedAt: timestampFromDate(this.clock()),
          revisionCount: current.revisionCount + 1n,
        });
      },
      (bridge) => create(responseSchema, { bridge } as never),
    );
  }

  #mutate<
    Request,
    RequestSchema extends Parameters<typeof toBinary>[0],
    ResponseSchema extends Parameters<typeof create>[0],
  >(
    actor: BridgeActor,
    bridgeUid: string,
    idempotencyKey: string,
    expectedRevisionCount: bigint,
    method: string,
    requestSchema: RequestSchema,
    request: Request,
    responseSchema: ResponseSchema,
    prepare: (() => void) | undefined,
    mutate: (current: Bridge) => Bridge,
    response: (bridge: Bridge) => MessageShape<ResponseSchema>,
  ): MessageShape<ResponseSchema> {
    validateActor(actor);
    requireUid(bridgeUid, "brg", "bridge_uid");
    requireIdempotencyKey(idempotencyKey);
    const requestBytes = toBinary(requestSchema, request as never);
    const transaction = this.database.transaction(() => {
      const replay = this.replay(
        actor.principalUid,
        method,
        bridgeUid,
        idempotencyKey,
        requestBytes,
        responseSchema,
      );
      if (replay !== undefined) return replay;
      prepare?.();
      const current = this.requiredBridge(bridgeUid);
      this.authority.authorize("write", { actor, bridge: current });
      if (current.revisionCount !== expectedRevisionCount) {
        throw new BridgeTransitionError("revision_count");
      }
      const updated = mutate(current);
      validateStoredBridge(updated);
      this.database.query(
        `UPDATE bridge_execution_leases SET state = ?
         WHERE bridge_uid = ? AND state IN (?, ?)`,
      ).run(
        ExecutionLeaseState.REVOKED,
        bridgeUid,
        ExecutionLeaseState.ISSUED,
        ExecutionLeaseState.CONSUMED,
      );
      this.replaceBridge(updated);
      const emittedAt = timestampRequiredDate(updated.updatedAt);
      this.queueLifecycleEvent(
        `bridge-updated/${updated.bridgeUid}/${updated.revisionCount}`,
        updated.spaceUid,
        bridgeUpdatedEvent(updated, actor),
        actor.participantUid,
        emittedAt,
      );
      const output = response(updated);
      this.recordReplay(
        actor.principalUid,
        method,
        bridgeUid,
        idempotencyKey,
        requestBytes,
        responseSchema,
        output,
      );
      return output;
    });
    const output = transaction.immediate();
    this.flushLifecycleOutbox();
    this.notify(bridgeUid);
    return output;
  }

  #validateDraft(
    draft: BridgeDraft,
    actor: BridgeActor,
  ): { readonly principalUid: string; readonly participantUid: string } {
    requireUid(draft.spaceUid, "spc", "bridge.space_uid");
    if (draft.name.length === 0 || draft.name !== draft.name.normalize("NFC")) {
      throw new BridgeValidationError("name");
    }
    if (draft.source === undefined || draft.source.kind === StreamKind.UNSPECIFIED) {
      throw new BridgeValidationError("source");
    }
    requireUid(draft.source.scopeUid, undefined, "bridge.source.scope_uid");
    if (this.source.deliveryClass(draft.source) !== "lossless") {
      throw new BridgeValidationError("BridgeSourceUnsupported");
    }
    if (draft.filter === undefined) throw new BridgeValidationError("filter");
    const filterCount = draft.filter.eventSelectors.length +
      draft.filter.participantUids.length + draft.filter.threadUids.length;
    if (filterCount > this.serviceLimits.maxFilterValues) {
      throw new BridgeValidationError("max_bridge_filter_values");
    }
    validateFilter(draft.filter);
    validateDestination(draft.destination, this.serviceLimits.maxCommandTimeoutMs);
    if (draft.autonomySessionUid === undefined) {
      throw new BridgeValidationError("autonomy_session_uid");
    }
    requireUid(draft.autonomySessionUid, "aut", "bridge.autonomy_session_uid");
    this.authority.requireActiveAutonomy(draft.autonomySessionUid);
    const execution = this.authority.executionIdentity(actor, draft.autonomySessionUid);
    requireUid(execution.principalUid, "pri", "execution_principal_uid");
    requireUid(execution.participantUid, "prt", "execution_participant_uid");
    try {
      this.source.validateAddressable(draft.source, execution.principalUid);
    } catch {
      throw new BridgeValidationError("BridgeSourceUnsupported");
    }
    return execution;
  }

}

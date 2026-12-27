import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { BoardEvent } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  BridgeEventSource,
  BridgeLifecycleEventSink,
  BridgeStreamBoundary,
} from "./bridge-service.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

/**
 * Exposes the existing lossless ledger readers to the Bridge cursor loop. It deliberately does
 * not subscribe through WebSocket: a Bridge is a Host-owned subscriber, but it consumes the same
 * durable sequence spaces and replay methods as every remote subscriber.
 */
export class DurableLedgerBridgeEventSource implements BridgeEventSource {
  readonly #repository: DurableSpaceLedgerRepository;

  constructor(repository: DurableSpaceLedgerRepository) {
    this.#repository = repository;
  }

  deliveryClass(stream: StreamRef): "lossless" | undefined {
    return isRepositoryLosslessKind(stream.kind) ? "lossless" : undefined;
  }

  validateAddressable(stream: StreamRef, principalUid: string): void {
    // Each boundary method owns the stream kind's resource and lifecycle validation:
    // live Space, exact Grant-audit Host, or retained completed download Transfer.
    this.boundary(stream, principalUid);
  }

  boundary(stream: StreamRef, principalUid?: string): BridgeStreamBoundary {
    switch (stream.kind) {
      case StreamKind.SPACE_LEDGER:
        this.#requireActiveSpaceSource(stream.scopeUid);
        return this.#repository.streamBoundary(stream.scopeUid);
      case StreamKind.BOARD_EVENTS:
        this.#requireActiveSpaceSource(stream.scopeUid);
        return this.#repository.boardStreamBoundary(stream.scopeUid);
      case StreamKind.MEMORY_EVENTS:
        this.#requireActiveSpaceSource(stream.scopeUid);
        return this.#repository.memoryStreamBoundary(stream.scopeUid);
      case StreamKind.GRANT_AUDIT:
        return this.#repository.grantAuditStreamBoundary(stream.scopeUid);
      case StreamKind.TRANSFER:
        if (principalUid === undefined) throw new TypeError("Transfer Bridge source requires its execution principal");
        return this.#repository.transferStreamBoundary(stream.scopeUid, principalUid);
      default:
        throw new TypeError("Bridge source is not a repository-backed lossless stream");
    }
  }

  read(stream: StreamRef, sequence: bigint, principalUid?: string): EventEnvelope | undefined {
    switch (stream.kind) {
      case StreamKind.SPACE_LEDGER:
        this.#requireActiveSpaceSource(stream.scopeUid);
        return this.#repository.replayPage(stream.scopeUid, sequence, 1, sequence)[0];
      case StreamKind.BOARD_EVENTS:
        this.#requireActiveSpaceSource(stream.scopeUid);
        return this.#repository.replayBoardPage(stream.scopeUid, sequence, 1, sequence)[0];
      case StreamKind.MEMORY_EVENTS:
        this.#requireActiveSpaceSource(stream.scopeUid);
        return this.#repository.replayMemoryPage(stream.scopeUid, sequence, 1, sequence)[0];
      case StreamKind.GRANT_AUDIT:
        return this.#repository.replayGrantAuditPage(stream.scopeUid, sequence, 1, sequence)[0];
      case StreamKind.TRANSFER:
        if (principalUid === undefined) return undefined;
        return this.#repository.replayTransferPage(
          stream.scopeUid,
          principalUid,
          sequence,
          1,
          sequence,
        )[0];
      default:
        return undefined;
    }
  }

  #requireActiveSpaceSource(spaceUid: string): void {
    if (this.#repository.findSpace(spaceUid)?.status !== SpaceStatus.ACTIVE) {
      throw new Error(`Bridge source Space is unavailable: ${spaceUid}`);
    }
  }

  observe(listener: (stream: StreamRef) => void): () => void {
    const removers = [
      this.#repository.observeCommits((commit) => listener({
        scopeUid: commit.spaceUid,
        kind: StreamKind.SPACE_LEDGER,
      } as StreamRef)),
      this.#repository.observeBoardCommits((commit) => listener({
        scopeUid: commit.spaceUid,
        kind: StreamKind.BOARD_EVENTS,
      } as StreamRef)),
      this.#repository.observeMemoryCommits((commit) => listener({
        scopeUid: commit.spaceUid,
        kind: StreamKind.MEMORY_EVENTS,
      } as StreamRef)),
      this.#repository.observeGrantAuditCommits((commit) => listener({
        scopeUid: commit.hostUid,
        kind: StreamKind.GRANT_AUDIT,
      } as StreamRef)),
    ];
    return () => removers.forEach((remove) => remove());
  }
}

/** Publishes the Bridge service's durable outbox into the canonical Space Board stream. */
export class DurableLedgerBridgeLifecycleEventSink implements BridgeLifecycleEventSink {
  readonly #repository: DurableSpaceLedgerRepository;

  constructor(repository: DurableSpaceLedgerRepository) {
    this.#repository = repository;
  }

  append(
    eventUid: string,
    spaceUid: string,
    event: BoardEvent,
    participantUid: string | undefined,
    emittedAt: Date,
  ): void {
    this.#repository.appendBridgeLifecycleBoardEvent(
      eventUid,
      spaceUid,
      event,
      participantUid,
      emittedAt,
    );
  }
}

function isRepositoryLosslessKind(kind: StreamKind): boolean {
  return kind === StreamKind.SPACE_LEDGER ||
    kind === StreamKind.BOARD_EVENTS ||
    kind === StreamKind.MEMORY_EVENTS ||
    kind === StreamKind.GRANT_AUDIT ||
    kind === StreamKind.TRANSFER;
}

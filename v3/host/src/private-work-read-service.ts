import {
  create,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";

import type {
  ListWorkAttemptsRequest,
  ListWorkItemsRequest,
  ListWorkSnapshotRequest,
  WorkSnapshotRow,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ListWorkAttemptsResponseSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
  DurableWorkResponseFrameCapacityError,
} from "./durable-space-ledger.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  decodeWorkPageCursor,
  encodeWorkPageCursor,
  InvalidWorkPageCursorError,
  type WorkPageCursorBinding,
  type WorkPageCursorPosition,
  WORK_LIST_METHODS,
  WORK_LIST_ORDERS,
} from "./work-page-cursor.ts";

export interface PrivateWorkReadSession {
  readonly principalUid: string;
  readonly revision: number;
}

export class PrivateWorkPageLimitError extends Error {
  constructor(
    readonly reason: "invalid" | "exceeds_maximum",
    readonly maximum: number,
  ) {
    super(
      reason === "invalid"
        ? "Work page limit must be a positive integer"
        : `Work page limit exceeds the configured maximum of ${maximum}`,
    );
    this.name = "PrivateWorkPageLimitError";
  }
}

/**
 * Private, authorization-independent Work read boundary.
 *
 * Future public routing must validate Space visibility and the profile.work/1 READ Grant before
 * calling this class. Keeping that ordering outside this helper prevents cursor authentication
 * from becoming an existence or authorization oracle.
 */
export class PrivateWorkReadService {
  readonly #repository: DurableSpaceLedgerRepository;
  readonly #cursorKey: Uint8Array;
  readonly #maximumFrameBytes: number;
  readonly #maximumPageSize: number;

  constructor(
    repository: DurableSpaceLedgerRepository,
    cursorKey: Uint8Array,
    maximumFrameBytes: number,
  ) {
    if (cursorKey.byteLength < 32) {
      throw new TypeError("Host cursor key must contain at least 32 bytes");
    }
    if (
      !Number.isSafeInteger(maximumFrameBytes) ||
      maximumFrameBytes <= 0
    ) {
      throw new TypeError(
        "Work read maximum frame bytes must be a positive safe integer",
      );
    }
    if (repository.boardEventMaxFrameBytes() !== maximumFrameBytes) {
      throw new TypeError(
        "Work reads require the repository Board and response frame limits to match",
      );
    }
    this.#repository = repository;
    this.#cursorKey = new Uint8Array(cursorKey);
    this.#maximumFrameBytes = maximumFrameBytes;
    this.#maximumPageSize = repository.workStorageLimits().maxPageSize;
  }

  listWorkItems(
    session: PrivateWorkReadSession,
    request: ListWorkItemsRequest,
  ): MessageShape<typeof ListWorkItemsResponseSchema> {
    const binding = this.#binding(
      session,
      request.spaceUid,
      WORK_LIST_METHODS.items,
      WORK_LIST_ORDERS.items,
    );
    const position = request.cursor === undefined
      ? undefined
      : this.#decode(request.cursor, binding);
    if (
      position !== undefined &&
      (
        position.snapshotSequence !== undefined ||
        position.rowCase !== "workItem"
      )
    ) {
      throw new InvalidWorkPageCursorError();
    }
    const page = this.#repository.listWorkItemPage({
      spaceUid: request.spaceUid,
      limit: this.#pageLimit(request.limit),
      ...(position === undefined
        ? {}
        : { afterWorkItemUid: position.uid }),
    });
    return this.#shapePage({
      schema: ListWorkItemsResponseSchema,
      rows: page.workItems,
      repositoryHasMore: page.nextWorkItemUid !== undefined,
      binding,
      positionFor: (workItem) => ({
        rowCase: "workItem",
        uid: workItem.workItemUid,
      }),
      payloadFor: (workItems, nextCursor) =>
        create(ListWorkItemsResponseSchema, {
          workItems: [...workItems],
          nextCursor,
        }),
    });
  }

  listWorkAttempts(
    session: PrivateWorkReadSession,
    request: ListWorkAttemptsRequest,
  ): MessageShape<typeof ListWorkAttemptsResponseSchema> {
    const binding = this.#binding(
      session,
      request.spaceUid,
      WORK_LIST_METHODS.attempts,
      WORK_LIST_ORDERS.attempts,
    );
    const position = request.cursor === undefined
      ? undefined
      : this.#decode(request.cursor, binding);
    if (
      position !== undefined &&
      (
        position.snapshotSequence !== undefined ||
        position.rowCase !== "workAttempt"
      )
    ) {
      throw new InvalidWorkPageCursorError();
    }
    const page = this.#repository.listWorkAttemptPage({
      spaceUid: request.spaceUid,
      limit: this.#pageLimit(request.limit),
      ...(position === undefined
        ? {}
        : { afterWorkAttemptUid: position.uid }),
    });
    return this.#shapePage({
      schema: ListWorkAttemptsResponseSchema,
      rows: page.workAttempts,
      repositoryHasMore: page.nextWorkAttemptUid !== undefined,
      binding,
      positionFor: (workAttempt) => ({
        rowCase: "workAttempt",
        uid: workAttempt.workAttemptUid,
      }),
      payloadFor: (workAttempts, nextCursor) =>
        create(ListWorkAttemptsResponseSchema, {
          workAttempts: [...workAttempts],
          nextCursor,
        }),
    });
  }

  listWorkSnapshot(
    session: PrivateWorkReadSession,
    request: ListWorkSnapshotRequest,
  ): MessageShape<typeof ListWorkSnapshotResponseSchema> {
    const binding = this.#binding(
      session,
      request.spaceUid,
      WORK_LIST_METHODS.snapshot,
      WORK_LIST_ORDERS.snapshot,
    );
    const position = request.cursor === undefined
      ? undefined
      : this.#decode(request.cursor, binding);
    if (
      position !== undefined &&
      (
        position.snapshotSequence === undefined ||
        position.rowCase === "bridge"
      )
    ) {
      throw new InvalidWorkPageCursorError();
    }
    const page = this.#repository.listWorkSnapshotPage({
      spaceUid: request.spaceUid,
      limit: this.#pageLimit(request.limit),
      ...(position === undefined
        ? {}
        : {
          snapshotSequence: position.snapshotSequence!,
          after: {
            rowCase: position.rowCase === "workItem"
              ? "workItem"
              : "workAttempt",
            uid: position.uid,
          },
        }),
    });
    return this.#shapePage({
      schema: ListWorkSnapshotResponseSchema,
      rows: page.rows,
      repositoryHasMore: page.next !== undefined,
      binding,
      positionFor: (row) => workSnapshotPosition(
        row,
        page.snapshotSequence,
      ),
      payloadFor: (rows, nextCursor) =>
        create(ListWorkSnapshotResponseSchema, {
          rows: [...rows],
          nextCursor,
          asOfSeq: page.snapshotSequence,
        }),
    });
  }

  #binding(
    session: PrivateWorkReadSession,
    spaceUid: string,
    method: WorkPageCursorBinding["method"],
    order: string,
  ): WorkPageCursorBinding {
    return {
      method,
      principalUid: session.principalUid,
      revision: session.revision,
      spaceUid,
      filter: "",
      order,
    };
  }

  #decode(
    token: string,
    binding: WorkPageCursorBinding,
  ): WorkPageCursorPosition {
    const position = decodeWorkPageCursor(
      this.#cursorKey,
      token,
      binding,
    );
    if (position instanceof Error) throw position;
    return position;
  }

  #pageLimit(limit: number | undefined): number {
    const resolved = limit ?? this.#maximumPageSize;
    if (!Number.isSafeInteger(resolved) || resolved <= 0) {
      throw new PrivateWorkPageLimitError(
        "invalid",
        this.#maximumPageSize,
      );
    }
    if (resolved > this.#maximumPageSize) {
      throw new PrivateWorkPageLimitError(
        "exceeds_maximum",
        this.#maximumPageSize,
      );
    }
    return resolved;
  }

  #shapePage<Desc extends DescMessage, Row>(
    options: {
      readonly schema: Desc;
      readonly rows: readonly Row[];
      readonly repositoryHasMore: boolean;
      readonly binding: WorkPageCursorBinding;
      readonly positionFor: (row: Row) => WorkPageCursorPosition;
      readonly payloadFor: (
        rows: readonly Row[],
        nextCursor: string | undefined,
      ) => MessageShape<Desc>;
    },
  ): MessageShape<Desc> {
    if (options.rows.length === 0 && options.repositoryHasMore) {
      throw new DurableLedgerInvariantError(
        "Work repository returned a non-advancing page",
      );
    }
    let minimumRequiredBytes = Number.POSITIVE_INFINITY;
    const cursorByCount = new Map<number, string>();
    const cursorFor = (emittedCount: number): string => {
      const cached = cursorByCount.get(emittedCount);
      if (cached !== undefined) return cached;
      const last = options.rows[emittedCount - 1];
      if (last === undefined) {
        throw new DurableLedgerInvariantError(
          "Work response shaping cannot advance an empty page",
        );
      }
      const cursor = encodeWorkPageCursor(
        this.#cursorKey,
        options.binding,
        options.positionFor(last),
      );
      cursorByCount.set(emittedCount, cursor);
      return cursor;
    };
    const evaluate = (
      emittedCount: number,
      forceCursor = false,
    ): {
      readonly payload: MessageShape<Desc>;
      readonly actualBytes: number;
    } => {
      const emitted = options.rows.slice(0, emittedCount);
      const hasMore =
        forceCursor ||
        emittedCount < options.rows.length ||
        options.repositoryHasMore;
      const nextCursor = hasMore
        ? cursorFor(emittedCount)
        : undefined;
      const payload = options.payloadFor(emitted, nextCursor);
      const actualBytes = protoJsonSuccessResponseFrameByteLength(
        options.schema,
        payload,
      );
      minimumRequiredBytes = Math.min(minimumRequiredBytes, actualBytes);
      return { payload, actualBytes };
    };

    if (options.rows.length === 0) {
      const empty = evaluate(0);
      if (empty.actualBytes <= this.#maximumFrameBytes) return empty.payload;
    } else {
      const complete = evaluate(options.rows.length);
      if (complete.actualBytes <= this.#maximumFrameBytes) {
        return complete.payload;
      }

      // Cursor text is base64url and therefore never JSON-escaped. Within a contiguous run of
      // equal cursor lengths, adding a repeated protobuf row strictly increases the exact encoded
      // response size. Binary-search each run from the largest prefix downward, avoiding an
      // O(page_size²) tail-reserialization path at the advertised maximum of 1,000 rows.
      let runEnd = options.rows.length - 1;
      while (runEnd >= 1) {
        const cursorLength = cursorFor(runEnd).length;
        let runStart = runEnd;
        while (
          runStart > 1 &&
          cursorFor(runStart - 1).length === cursorLength
        ) {
          runStart -= 1;
        }
        let low = runStart;
        let high = runEnd;
        let best:
          | {
            readonly payload: MessageShape<Desc>;
            readonly actualBytes: number;
          }
          | undefined;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          const candidate = evaluate(middle, true);
          if (candidate.actualBytes <= this.#maximumFrameBytes) {
            best = candidate;
            low = middle + 1;
          } else {
            high = middle - 1;
          }
        }
        if (best !== undefined) return best.payload;
        runEnd = runStart - 1;
      }
    }
    throw new DurableWorkResponseFrameCapacityError(
      options.schema.typeName,
      minimumRequiredBytes,
      this.#maximumFrameBytes,
    );
  }
}

function workSnapshotPosition(
  row: WorkSnapshotRow,
  snapshotSequence: bigint,
): WorkPageCursorPosition {
  if (row.row.case === "workItem") {
    return {
      snapshotSequence,
      rowCase: "workItem",
      uid: row.row.value.workItemUid,
    };
  }
  if (row.row.case === "workAttempt") {
    return {
      snapshotSequence,
      rowCase: "workAttempt",
      uid: row.row.value.workAttemptUid,
    };
  }
  if (row.row.case === "bridge") {
    return {
      snapshotSequence,
      rowCase: "bridge",
      uid: row.row.value.bridgeUid,
    };
  }
  throw new DurableLedgerInvariantError(
    "Work snapshot row arm is unavailable",
  );
}

/**
 * Free helper functions extracted from host-router.ts. Pure move: these already
 * sat outside every class in the module. Behaviour unchanged.
 */

import {
  clone,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import type {
  MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  QueryMemoryRequestSchema,
  WriteMemoryEntryRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";

import {
  RoutedRequest,
} from "./host-router.ts";
import {
  canonicalizeContentPartJson,
  compareTimestampDescending,
  compareUtf8,
  invalidPayload,
  notFound,
  protocolError,
  routedError,
  timestampFilter,
  uniqueUtf8,
} from "./host-router-helpers-misc.ts";

export function memoryFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof DurableLedgerInvariantError) {
    if (
      error.message.includes("idempotency key was already used") ||
      error.message.includes("cannot supersede two") ||
      error.message.includes("different predecessors") ||
      error.message.includes("belongs to another Space") ||
      error.message.includes("newer than the memory stream")
    ) return invalidPayload(requestUid, error.message);
    if (
      error.message.includes("already superseded") ||
      error.message.includes("predecessor is not current") ||
      error.message.includes("Space is not active") ||
      error.message.includes("memory stream has ended")
    ) {
      return routedError(
        requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, error.message),
      );
    }
    if (error.message.includes("does not exist")) {
      return notFound(requestUid, "Memory resource");
    }
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "durable memory operation failed"),
  );
}

export function canonicalWriteMemoryEntryRequestBytes(
  request: MessageShape<typeof WriteMemoryEntryRequestSchema>,
): Uint8Array {
  const canonical = clone(WriteMemoryEntryRequestSchema, request);
  canonicalizeContentPartJson(canonical.parts);
  canonical.tags = uniqueUtf8(canonical.tags);
  return toBinary(WriteMemoryEntryRequestSchema, canonical, {
    writeUnknownFields: false,
  });
}

export function memoryQueryFilter(
  request: MessageShape<typeof QueryMemoryRequestSchema>,
): string {
  return JSON.stringify([
    [...new Set(request.kinds)].sort((left, right) => left - right),
    uniqueUtf8(request.tags),
    uniqueUtf8(request.keys),
    request.includeSuperseded,
    request.includeArchived,
    request.createdAfterAt === undefined ? null : timestampFilter(request.createdAfterAt),
    request.createdBeforeAt === undefined ? null : timestampFilter(request.createdBeforeAt),
  ]);
}

export function compareMemoryOrderToCursor(
  entry: MemoryEntry,
  createdAt: MessageShape<typeof TimestampSchema>,
  memoryEntryUid: string,
): number {
  return compareTimestampDescending(entry.createdAt, createdAt) ||
    compareUtf8(entry.memoryEntryUid, memoryEntryUid);
}

export type MemoryPageCursor = {
  readonly v: 1;
  readonly k: "memory";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
  readonly f: string;
  readonly t: string;
  readonly n: number;
  readonly l: string;
};

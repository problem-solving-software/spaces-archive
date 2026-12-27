import {
  equals,
  fromBinary,
} from "@bufbuild/protobuf";

import type {
  DeleteSpaceRequest,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  DeleteSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  DurableLedgerInvariantError,
  VoiceStorageLimits,
} from "./durable-space-ledger.ts";

export function sameDeleteSpaceRequest(
  left: Uint8Array,
  right: Uint8Array,
): boolean {
  let leftRequest: DeleteSpaceRequest;
  let rightRequest: DeleteSpaceRequest;
  try {
    leftRequest = fromBinary(DeleteSpaceRequestSchema, left);
    rightRequest = fromBinary(DeleteSpaceRequestSchema, right);
  } catch {
    throw new DurableLedgerInvariantError(
      "stored DeleteSpace idempotency request is invalid",
    );
  }
  return equals(DeleteSpaceRequestSchema, leftRequest, rightRequest);
}

export function validateVoiceStorageLimits(
  limits: VoiceStorageLimits,
): VoiceStorageLimits {
  const values = [
    limits.maxCaptureDurationMilliseconds,
    limits.maxRawAudioBytes,
    limits.maxOfflineAudioRetentionMilliseconds,
    limits.maxFinalTranscriptBytes,
    limits.maxRouteCandidateCount,
    limits.maxSpokenTextScalarCount,
    limits.maxStreamedAudioBytes,
    limits.maxStreamedAudioDurationMilliseconds,
  ];
  if (
    values.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
    limits.maxRouteCandidateCount > 0xffff_ffff ||
    limits.maxSpokenTextScalarCount > 0xffff_ffff
  ) {
    throw new DurableLedgerInvariantError(
      "Voice storage limits are invalid",
    );
  }
  return Object.freeze({ ...limits });
}

export function requireSpace(actual: string, expected: string, label: string): void {
  if (actual !== expected) {
    throw new DurableLedgerInvariantError(`${label} belongs to another Space`);
  }
}

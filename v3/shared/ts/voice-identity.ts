import {
  clone,
  create,
  toBinary,
  toJson,
} from "@bufbuild/protobuf";
import type { JsonObject } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";

import type {
  BeginPttRequest,
  CommitPttRequest,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  BeginPttRequestSchema,
  CommitPttRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceRoute,
  VoiceRouteCandidate,
  VoiceRouteConfirmation,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  VoiceRouteCandidateSchema,
  VoiceRouteConfirmationSchema,
  VoiceRouteSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";

const VOICE_ROUTE_CANDIDATE_DOMAIN = new TextEncoder().encode(
  "spaces.v1/voice-route-candidate\0",
);
const VOICE_TRANSCRIPT_WHITESPACE_ONLY =
  /^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*$/u;

export function voiceTranscriptIsEmpty(value: string): boolean {
  return VOICE_TRANSCRIPT_WHITESPACE_ONLY.test(value);
}

export function canonicalBeginPttRequestBytes(
  request: BeginPttRequest,
): Uint8Array {
  return toBinary(
    BeginPttRequestSchema,
    clone(BeginPttRequestSchema, request),
    { writeUnknownFields: false },
  );
}

export function canonicalCommitPttRequestBytes(
  request: CommitPttRequest,
): Uint8Array {
  return toBinary(
    CommitPttRequestSchema,
    clone(CommitPttRequestSchema, request),
    { writeUnknownFields: false },
  );
}

export function voiceCaptureIdempotencyKey(
  originatingClientUid: string,
  captureIdempotencyKey: string,
): string {
  if (
    !typedUuidV7(originatingClientUid, "cli") ||
    captureIdempotencyKey.length === 0 ||
    captureIdempotencyKey.includes("\0")
  ) {
    throw new TypeError("Voice capture identity is invalid");
  }
  return `${originatingClientUid}\0${captureIdempotencyKey}`;
}

export function voiceRouteCandidateDigest(route: VoiceRoute): Uint8Array {
  return sha256([
    VOICE_ROUTE_CANDIDATE_DOMAIN,
    canonicalProtoBytes(VoiceRouteSchema, route),
  ]);
}

export function canonicalVoiceRouteConfirmation(
  callUid: string,
  candidates: readonly VoiceRouteCandidate[],
): VoiceRouteConfirmation {
  const ordered = candidates.map((candidate) => {
    if (candidate.route === undefined) {
      throw new TypeError("Voice route candidate is missing its route");
    }
    const expected = voiceRouteCandidateDigest(candidate.route);
    if (!Buffer.from(expected).equals(Buffer.from(candidate.candidateSha256))) {
      throw new TypeError("Voice route candidate digest is invalid");
    }
    canonicalProtoBytes(VoiceRouteCandidateSchema, candidate);
    return clone(VoiceRouteCandidateSchema, candidate);
  }).sort((left, right) => compareUtf8(left.optionKey, right.optionKey));
  if (ordered.length === 0) {
    throw new TypeError("Voice route confirmation requires candidates");
  }
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index - 1]!.optionKey === ordered[index]!.optionKey) {
      throw new TypeError("Voice route confirmation has duplicate option_key");
    }
  }
  const confirmation = create(VoiceRouteConfirmationSchema, {
    callUid,
    candidates: ordered,
  });
  confirmation.candidateSetSha256 = sha256([
    canonicalProtoBytes(VoiceRouteConfirmationSchema, confirmation),
  ]);
  return confirmation;
}

export function voiceRouteConfirmationStruct(
  confirmation: VoiceRouteConfirmation,
): JsonObject {
  return toJson(
    VoiceRouteConfirmationSchema,
    confirmation,
  ) as JsonObject;
}

function sha256(parts: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function typedUuidV7(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  return match !== null &&
    match[1]![12] === "7" &&
    ["8", "9", "a", "b"].includes(match[1]![16]!);
}

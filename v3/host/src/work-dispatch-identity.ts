import { clone, create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";

import type {
  ContentPart,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ContentPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateDispatchRequest,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateDispatchRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type {
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { canonicalCreateDispatchRequestBytes } from "../../shared/ts/create-dispatch-identity.ts";

export { canonicalCreateDispatchRequestBytes } from "../../shared/ts/create-dispatch-identity.ts";

export const WORK_DISPATCH_METHOD =
  "spaces.v1.ConversationService.CreateDispatch";

const WORK_DISPATCH_KEY_PREFIX = "work/";
const WORK_DISPATCH_KEY_SUFFIX = "/dispatch";
const WORK_DISPATCH_BINDING_DOMAIN =
  "spaceskit:work-dispatch-binding:v1\0";

export class InvalidWorkDispatchIdentityError extends Error {
  constructor(message = "Work Dispatch identity is invalid") {
    super(message);
    this.name = "InvalidWorkDispatchIdentityError";
  }
}

export function workDispatchIdempotencyKey(
  workAttemptUid: string,
): string {
  requireTypedUuidV7(workAttemptUid, "run");
  return `${WORK_DISPATCH_KEY_PREFIX}${workAttemptUid}${WORK_DISPATCH_KEY_SUFFIX}`;
}

export function createWorkDispatchRequest(
  workItem: WorkItem,
  workAttemptUid: string,
): CreateDispatchRequest {
  if (
    !typedUuidV7(workItem.workItemUid, "wrk") ||
    !typedUuidV7(workItem.spaceUid, "spc") ||
    !typedUuidV7(workItem.threadUid, "thr") ||
    !typedUuidV7(workItem.executionPrincipalUid, "pri") ||
    !typedUuidV7(workItem.executionParticipantUid, "prt") ||
    (
      workItem.autonomySessionUid !== undefined &&
      !typedUuidV7(workItem.autonomySessionUid, "aut")
    ) ||
    workItem.state !== WorkItemState.RUNNING ||
    workItem.lastAttemptUid !== workAttemptUid ||
    workItem.promptParts.length === 0 ||
    workItem.promptParts.some((part) => part.part.case === undefined) ||
    workItem.targetParticipantUids.length === 0 ||
    new Set(workItem.targetParticipantUids).size !==
      workItem.targetParticipantUids.length ||
    workItem.targetParticipantUids.some((participantUid) =>
      !typedUuidV7(participantUid, "prt")
    )
  ) {
    throw new InvalidWorkDispatchIdentityError();
  }
  return create(CreateDispatchRequestSchema, {
    spaceUid: workItem.spaceUid,
    threadUid: workItem.threadUid,
    parts: workItem.promptParts.map((part) =>
      cloneContentPart(part)
    ),
    targetParticipantUids: [...workItem.targetParticipantUids],
    idempotencyKey: workDispatchIdempotencyKey(workAttemptUid),
    autonomySessionUid: workItem.autonomySessionUid,
  });
}

export function workDispatchBindingSha256(
  workAttemptUid: string,
  request: CreateDispatchRequest,
  authorityPolicyRevisionSha256: Uint8Array,
  authorityBindingSha256: Uint8Array,
): Uint8Array {
  const expectedKey = workDispatchIdempotencyKey(workAttemptUid);
  if (
    request.idempotencyKey !== expectedKey ||
    authorityPolicyRevisionSha256.byteLength !== 32 ||
    authorityBindingSha256.byteLength !== 32
  ) {
    throw new InvalidWorkDispatchIdentityError();
  }
  const canonicalRequestBytes =
    canonicalCreateDispatchRequestBytes(request);
  return createHash("sha256")
    .update(WORK_DISPATCH_BINDING_DOMAIN, "utf8")
    .update(lengthPrefixed(Buffer.from(WORK_DISPATCH_METHOD, "utf8")))
    .update(lengthPrefixed(
      Buffer.from(CreateDispatchRequestSchema.typeName, "utf8"),
    ))
    .update(lengthPrefixed(Buffer.from(expectedKey, "utf8")))
    .update(lengthPrefixed(Buffer.from(workAttemptUid, "utf8")))
    .update(lengthPrefixed(canonicalRequestBytes))
    .update(authorityPolicyRevisionSha256)
    .update(authorityBindingSha256)
    .digest();
}

function cloneContentPart(part: ContentPart): ContentPart {
  return clone(ContentPartSchema, part);
}


function lengthPrefixed(value: Uint8Array): Uint8Array {
  if (value.byteLength > 0xffff_ffff) {
    throw new InvalidWorkDispatchIdentityError();
  }
  const result = Buffer.alloc(4 + value.byteLength);
  result.writeUInt32BE(value.byteLength, 0);
  result.set(value, 4);
  return result;
}

function requireTypedUuidV7(value: string, prefix: string): void {
  if (!typedUuidV7(value, prefix)) {
    throw new InvalidWorkDispatchIdentityError();
  }
}

function typedUuidV7(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  return match !== null &&
    match[1]![12] === "7" &&
    ["8", "9", "a", "b"].includes(match[1]![16]!);
}

import { clone, toBinary } from "@bufbuild/protobuf";
import type { ContentPart } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateDispatchRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type { CreateDispatchRequest } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

/** Spec-04 CreateDispatch identity: known fields, with canonical Struct JSON. */
export function canonicalCreateDispatchRequestBytes(
  request: CreateDispatchRequest,
): Uint8Array {
  const canonical = clone(CreateDispatchRequestSchema, request);
  canonicalizeContentPartJson(canonical.parts);
  return toBinary(CreateDispatchRequestSchema, canonical, { writeUnknownFields: false });
}

function canonicalizeContentPartJson(parts: readonly ContentPart[]): void {
  for (const part of parts) {
    if (part.part.case === "extension") {
      part.part.value.payload = canonicalJson(part.part.value.payload) as typeof part.part.value.payload;
    } else if (part.part.case === "toolUse") {
      part.part.value.input = canonicalJson(part.part.value.input) as typeof part.part.value.input;
      canonicalizeContentPartJson(part.part.value.resultParts);
    }
  }
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort(compareUtf8).map((key) => [key, canonicalJson(record[key])]));
}

function compareUtf8(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

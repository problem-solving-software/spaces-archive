import { toJsonString, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { randomUUID } from "node:crypto";

export function protoJson<T extends Message>(schema: GenMessage<T>, message: T): string {
  return toJsonString(schema, message);
}

export function idempotencyKey(kind: string): string {
  return `spaces-cli-${kind}-${randomUUID()}`;
}

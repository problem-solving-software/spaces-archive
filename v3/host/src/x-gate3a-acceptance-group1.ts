

import type {
  Ask,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskSchema,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

export function canonicalTurnRecord(turn: Turn): string {
  return Buffer.from(canonicalProtoBytes(TurnSchema, turn)).toString("hex");
}

export function canonicalAskRecord(ask: Ask): string {
  return Buffer.from(canonicalProtoBytes(AskSchema, ask)).toString("hex");
}

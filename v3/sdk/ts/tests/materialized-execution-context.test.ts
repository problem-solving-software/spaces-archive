import { expect, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import fixture from "../../../conformance/fixtures/v1/materialized-execution-context.json";
import {
  ContentPartSchema,
  TextPartSchema,
} from "../src/gen/spaces/v1/conversation_types_pb.ts";
import {
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../../shared/ts/canonical-proto.ts";

test("materialized execution context matches the shared Swift canonical vector", () => {
  const value = create(MaterializedExecutionContextSchema, {
    inputTurnUid: fixture.input_turn_uid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: fixture.turn_uid,
      participantUid: fixture.participant_uid,
      threadUid: fixture.thread_uid,
      spaceUid: fixture.space_uid,
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: fixture.text }) },
        }),
      })],
    })],
  });
  const bytes = canonicalProtoBytes(MaterializedExecutionContextSchema, value);
  expect(Buffer.from(bytes).toString("hex")).toBe(fixture.canonical_binary_hex);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    fixture.canonical_sha256_hex,
  );
  expect(fromBinary(MaterializedExecutionContextSchema, bytes)).toEqual(value);
});

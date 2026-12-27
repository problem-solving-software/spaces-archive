import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { ContextManifestSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { TurnSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { assembleIntelligencePrompt, intelligenceContextDigest } from "./intelligence-prompt-assembly.ts";

const makeTurn = (turnUid: string, text: string, seconds: bigint) => create(TurnSchema, { turnUid, spaceUid: "spc_1", threadUid: "thr_1", participantUid: "prt_1", createdAt: { seconds, nanos: 0 }, parts: [{ part: { case: "text", value: { text } } }] });
test("assembles prior turns before the complete input deterministically", () => {
  const prior = makeTurn("trn_prior", "prior", 1n);
  const input = makeTurn("trn_input", "input", 2n);
  const prompt = assembleIntelligencePrompt(input, [prior], { participant: () => ({ role: "human", displayName: "Owner" }) });
  expect(prompt.indexOf("prior")).toBeLessThan(prompt.indexOf("input"));
  expect(prompt).toContain("turn_uid=trn_prior");
  expect(prompt).toContain("display_name=Owner");
  expect(prompt).toBe(assembleIntelligencePrompt(input, [prior], { participant: () => ({ role: "human", displayName: "Owner" }) }));
});

test("digest changes when the selected material changes", () => {
  expect(intelligenceContextDigest(create(ContextManifestSchema, { turnUids: ["trn_one"] }), "same"))
    .not.toEqual(intelligenceContextDigest(create(ContextManifestSchema, { turnUids: ["trn_two"] }), "same"));
});

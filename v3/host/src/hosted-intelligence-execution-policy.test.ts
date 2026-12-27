import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { ExecutionProfile, TurnSchema, TurnStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ContextManifestSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { assembleIntelligencePrompt, intelligenceContextDigest } from "./intelligence-prompt-assembly.ts";
import { createHostedIntelligenceExecutionPolicy, HostedIntelligenceContextError, HOSTED_INTELLIGENCE_HARNESS_REF } from "./hosted-intelligence-execution-policy.ts";

test("preselects the Foundation Models ephemeral restricted session", () => {
  const participant = { kind: ParticipantKind.HOSTED_AGENT, agentUid: "agt_fm", participantUid: "par_fm", principalUid: "prn_fm" };
  const input = create(TurnSchema, { turnUid: "trn_input", spaceUid: "spc_1", threadUid: "thr_1", participantUid: "prn_owner", status: TurnStatus.COMPLETED, parts: [{ part: { case: "text", value: { text: "hello" } } }] });
  const target = create(TurnSchema, { turnUid: "trn_target", spaceUid: "spc_1", threadUid: "thr_1", participantUid: participant.participantUid, status: TurnStatus.QUEUED });
  const prior = create(TurnSchema, { turnUid: "trn_prior", spaceUid: "spc_1", threadUid: "thr_1", participantUid: "prn_owner", status: TurnStatus.COMPLETED, parts: [{ part: { case: "text", value: { text: "prior" } } }] });
  const policy = createHostedIntelligenceExecutionPolicy({ repository: { findParticipant: () => participant, listPriorTurns: () => [prior] } as never, agentUid: "agt_fm", modelRef: "apple.default", allocateUid: () => "ags_fm" });
  const prepared = policy({ dispatch: {} as never, inputTurn: input, targetTurn: target });
  expect(prepared?.executionProfile).toBe(ExecutionProfile.RESTRICTED);
  expect(prepared?.agentSession.harnessRef).toBe(HOSTED_INTELLIGENCE_HARNESS_REF);
  expect(prepared?.agentSession.providerRef).toBe("apple");
  expect(prepared?.agentSession.providerSessionPersistence).toBe(1);
  expect(prepared?.agentSession.providerSessionRef).toBeUndefined();
  expect(prepared?.agentSession.providerStateRef).toBeUndefined();
  expect(prepared?.authority.resources?.maximumWallTimeMs).toBeGreaterThan(0n);
  expect(prepared?.materializedContext.turns.map(({ turnUid }) => turnUid)).toEqual(["trn_prior", "trn_input"]);
  expect(prepared?.contextManifest.turnUids).toEqual(["trn_prior", "trn_input"]);
  expect(prepared?.contextManifestPromptText).toContain("prior");
});

test("self-digests the cleared Foundation Models context manifest", () => {
  const participant = { kind: ParticipantKind.HOSTED_AGENT, agentUid: "agt_fm", participantUid: "par_fm" };
  const input = create(TurnSchema, { turnUid: "trn_input", spaceUid: "spc_1", threadUid: "thr_1", participantUid: "prn_owner", status: TurnStatus.COMPLETED, parts: [{ part: { case: "text", value: { text: "hello" } } }] });
  const target = create(TurnSchema, { turnUid: "trn_target", spaceUid: "spc_1", threadUid: "thr_1", participantUid: participant.participantUid, status: TurnStatus.QUEUED });
  const policy = createHostedIntelligenceExecutionPolicy({ repository: { findParticipant: () => participant } as never, agentUid: "agt_fm", modelRef: "apple.default", allocateUid: () => "ags_fm" });
  const prepared = policy({ dispatch: {} as never, inputTurn: input, targetTurn: target })!;
  const manifest = prepared.contextManifest;
  const cleared = create(ContextManifestSchema, { ...manifest, canonicalSha256: new Uint8Array() });
  const prompt = assembleIntelligencePrompt(input, [], { participant: () => undefined });
  const expected = intelligenceContextDigest(cleared, prompt);
  expect(manifest.canonicalSha256.byteLength).toBe(32);
  expect(manifest.canonicalSha256).toEqual(expected);
});

test("refuses a Codex participant and an unknown participant", () => {
  const participant = { kind: ParticipantKind.HOSTED_AGENT, agentUid: "agt_fm", participantUid: "par_fm" };
  const input = create(TurnSchema, { turnUid: "trn_input", spaceUid: "spc_1", threadUid: "thr_1", participantUid: "prn_owner", status: TurnStatus.COMPLETED, parts: [{ part: { case: "text", value: { text: "hello" } } }] });
  const target = create(TurnSchema, { turnUid: "trn_target", spaceUid: "spc_1", threadUid: "thr_1", participantUid: participant.participantUid, status: TurnStatus.QUEUED });
  const codexParticipant = { ...participant, agentUid: "agt_codex" };
  const refusesCodex = createHostedIntelligenceExecutionPolicy({ repository: { findParticipant: () => codexParticipant } as never, agentUid: "agt_fm", modelRef: "apple.default", allocateUid: () => "uid" } as never);
  expect(refusesCodex({ dispatch: {} as never, inputTurn: input, targetTurn: target })).toBeUndefined();
  const refusesUnknown = createHostedIntelligenceExecutionPolicy({ repository: { findParticipant: () => undefined } as never, agentUid: "agt_fm", modelRef: "apple.default", allocateUid: () => "uid" } as never);
  expect(refusesUnknown({ dispatch: {} as never, inputTurn: input, targetTurn: target })).toBeUndefined();
});

test("refuses an input that cannot fit the native 65536-byte prompt frame", () => {
  const participant = { kind: ParticipantKind.HOSTED_AGENT, agentUid: "agt_fm", participantUid: "par_fm" };
  const input = create(TurnSchema, { turnUid: "trn_input", spaceUid: "spc_1", threadUid: "thr_1", participantUid: "prn_owner", status: TurnStatus.COMPLETED, parts: [{ part: { case: "text", value: { text: "x".repeat(65_536) } } }] });
  const target = create(TurnSchema, { turnUid: "trn_target", spaceUid: "spc_1", threadUid: "thr_1", participantUid: participant.participantUid, status: TurnStatus.QUEUED });
  const policy = createHostedIntelligenceExecutionPolicy({ repository: { findParticipant: () => participant }, agentUid: "agt_fm", modelRef: "apple.default", allocateUid: () => "ags_fm" });
  expect(() => policy({ dispatch: {} as never, inputTurn: input, targetTurn: target })).toThrow(HostedIntelligenceContextError);
  try { policy({ dispatch: {} as never, inputTurn: input, targetTurn: target }); } catch (error) { expect((error as HostedIntelligenceContextError).message).toContain("65536"); }
});

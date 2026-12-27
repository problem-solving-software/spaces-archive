import { clone, create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { PrincipalKind, PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";

function identity(): HostedAgentIdentity {
  const participant = create(ParticipantSchema, {
    participantUid: "prt_018f0e7e2a0b70008000000000000001",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Codex",
    agentUid: "agt_018f0e7e2a0b70008000000000000001",
    principalUid: "pri_018f0e7e2a0b70008000000000000001",
    createdAt: create(TimestampSchema, { seconds: 1_750_000_000n }),
  });
  const principal = create(PrincipalSchema, {
    principalUid: participant.principalUid!,
    kind: PrincipalKind.HOSTED_AGENT,
    displayName: "Codex",
    localOwner: false,
  });
  return {
    agentUid: participant.agentUid!,
    principalUid: participant.principalUid!,
    participantUid: participant.participantUid,
    runtimeBindingRef: "spaces.native-hosted-codex/1",
    participant,
    principal,
  };
}

test("required Participants reconcile existing active Spaces and join new Spaces atomically", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-required-participant-"));
  const path = join(directory, "ledger.sqlite3");
  const hosted = identity().participant;
  const requiredParticipant = clone(ParticipantSchema, hosted);
  const now = create(TimestampSchema, { seconds: 1_750_000_000n });
  const creator = create(ParticipantSchema, {
    participantUid: "prt_018f0e7e2a0b70008000000000000011",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: now,
  });
  const repository = new DurableSpaceLedgerRepository(path, () => new Date(1_750_000_000_000), {
    requiredParticipants: [requiredParticipant],
  });
  hosted.displayName = "caller mutation must not alter the cloned requirement";
  const createSpace = (target: DurableSpaceLedgerRepository, spaceUid: string, threadUid: string) => target.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: spaceUid,
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: creator.participantUid,
      createdAt: now,
      updatedAt: now,
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Thread",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: creator.participantUid,
      createdAt: now,
      updatedAt: now,
    }),
    creator,
  });
  createSpace(repository, "spc_018f0e7e2a0b70008000000000000011", "thr_018f0e7e2a0b70008000000000000011");
  expect(repository.participantInSpace("spc_018f0e7e2a0b70008000000000000011", hosted.participantUid)?.displayName).toBe("Codex");
  repository.close();

  // Simulate a stale roster projection; reopening with the required Participant repairs it before
  // the repository is exposed to callers.
  const database = new Database(path);
  database.query("DELETE FROM space_participants WHERE participant_uid = ?").run(hosted.participantUid);
  database.close();
  const reopened = new DurableSpaceLedgerRepository(path, () => new Date(1_750_000_000_000), {
    requiredParticipants: [requiredParticipant],
  });
  expect(reopened.participantInSpace("spc_018f0e7e2a0b70008000000000000011", requiredParticipant.participantUid)).toBeDefined();
  createSpace(reopened, "spc_018f0e7e2a0b70008000000000000012", "thr_018f0e7e2a0b70008000000000000012");
  expect(reopened.participantInSpace("spc_018f0e7e2a0b70008000000000000012", requiredParticipant.participantUid)).toBeDefined();
  reopened.close();
  rmSync(directory, { recursive: true, force: true });
});

test("rejects a deactivated required Participant before opening the database", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-invalid-required-participant-"));
  const path = join(directory, "ledger.sqlite3");
  const hosted = identity().participant;
  hosted.deactivatedAt = create(TimestampSchema, { seconds: 1_750_000_001n });
  expect(() => new DurableSpaceLedgerRepository(path, () => new Date(), {
    requiredParticipants: [hosted],
  })).toThrow();
  expect(existsSync(path)).toBe(false);
  rmSync(directory, { recursive: true, force: true });
});

test("two required hosted Participants both join new Spaces and survive reopen-reconcile", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-two-required-participants-"));
  const path = join(directory, "ledger.sqlite3");
  const codex = clone(ParticipantSchema, identity().participant);
  const intelligence = clone(ParticipantSchema, identity().participant);
  intelligence.participantUid = "prt_018f0e7e2a0b70008000000000000021";
  intelligence.agentUid = "agt_018f0e7e2a0b70008000000000000022";
  intelligence.displayName = "Apple Intelligence";
  const now = create(TimestampSchema, { seconds: 1_750_000_000n });
  const creator = create(ParticipantSchema, {
    participantUid: "prt_018f0e7e2a0b70008000000000000031",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: now,
  });
  const spaceUid = "spc_018f0e7e2a0b70008000000000000031";
  const threadUid = "thr_018f0e7e2a0b70008000000000000031";
  const open = () => new DurableSpaceLedgerRepository(path, () => new Date(1_750_000_000_000), {
    requiredParticipants: [codex, intelligence],
  });
  const repository = open();
  repository.createSpace({
    space: create(SpaceSchema, { spaceUid, name: spaceUid, status: SpaceStatus.ACTIVE, defaultThreadUid: threadUid, createdByParticipantUid: creator.participantUid, createdAt: now, updatedAt: now }),
    defaultThread: create(ThreadSchema, { threadUid, spaceUid, title: "Thread", status: ThreadStatus.ACTIVE, createdByParticipantUid: creator.participantUid, createdAt: now, updatedAt: now }),
    creator,
  });
  expect(repository.participantInSpace(spaceUid, codex.participantUid)?.displayName).toBe("Codex");
  expect(repository.participantInSpace(spaceUid, intelligence.participantUid)?.displayName).toBe("Apple Intelligence");
  repository.close();
  const database = new Database(path);
  database.query("DELETE FROM space_participants WHERE participant_uid = ?").run(intelligence.participantUid);
  database.close();
  const reopened = open();
  expect(reopened.participantInSpace(spaceUid, intelligence.participantUid)).toBeDefined();
  expect(reopened.participantInSpace(spaceUid, codex.participantUid)).toBeDefined();
  reopened.close();
  rmSync(directory, { recursive: true, force: true });
});


test("required identities exist before any Space and cannot be rewritten on reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-required-host-identity-"));
  const path = join(directory, "ledger.sqlite3");
  const participant = identity().participant;
  try {
    const repository = new DurableSpaceLedgerRepository(path, undefined, { requiredParticipants: [participant] });
    expect(repository.findParticipant(participant.participantUid)).toEqual(participant);
    repository.close();
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("SELECT count(*) AS count FROM spaces").get()).toEqual({ count: 0 });
      expect(db.query("SELECT count(*) AS count FROM space_participants").get()).toEqual({ count: 0 });
    } finally { db.close(); }
    expect(() => new DurableSpaceLedgerRepository(path, undefined, { requiredParticipants: [{ ...participant, displayName: "silent replacement" }] })).toThrow("participant identity is immutable");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

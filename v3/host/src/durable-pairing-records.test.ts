import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { Database } from "bun:sqlite";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  PairingTranscriptSchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { DurablePairingRecords, PAIRING_RECORDS_TABLE_SQL } from "./durable-pairing-records.ts";
import { transportTestUid } from "./durable-host-security-helpers.ts";

function transcript(uid = transportTestUid("prc", 1)) {
  return create(PairingTranscriptSchema, {
    formatVersion: 1,
    protocolRevision: 1,
    pairingCeremonyUid: uid,
    hostUid: transportTestUid("host", 2),
    clientUid: transportTestUid("clt", 3),
    principalUid: transportTestUid("pri", 4),
    participantUid: transportTestUid("prt", 5),
    clientDisplayName: "Test phone",
    clientPlatformRef: "ios",
    createdAt: create(TimestampSchema, { seconds: 100n }),
    expiresAt: create(TimestampSchema, { seconds: 200n }),
    encryptionSuiteRef: "Noise_XX_25519_ChaChaPoly_SHA256",
    approvalMethodRef: "local-user-presence",
  });
}
function digest(fill: number): Uint8Array { return new Uint8Array(32).fill(fill); }
function signature(fill: number): Uint8Array { return new Uint8Array(64).fill(fill); }
function setup(): Database {
  const db = new Database(":memory:", { strict: true });
  db.exec(PAIRING_RECORDS_TABLE_SQL);
  return db;
}
function accepted(uid = transportTestUid("prc", 1)) {
  return { tokenDigest: digest(1), claimDigest: digest(2), transcript: transcript(uid) };
}

describe("durable pairing records", () => {
  test("requires caller transaction and preserves immutable accepted record", () => {
    const db = setup();
    const records = new DurablePairingRecords(db, () => new Date(150_000));
    const input = accepted();
    expect(() => records.insertAccepted(input)).toThrow("transaction");
    const tx = db.transaction(() => records.insertAccepted(input));
    tx.immediate();
    expect(records.read(input.transcript.pairingCeremonyUid)?.state).toBe("awaiting-approval");
    expect(() => db.transaction(() => records.insertAccepted(input)).immediate()).toThrow();
    db.close(false);
  });

  test("transitions approval and consumption atomically, rejecting invalid transitions", () => {
    const db = setup();
    const records = new DurablePairingRecords(db, () => new Date(150_000));
    const input = accepted();
    db.transaction(() => records.insertAccepted(input)).immediate();
    expect(() => db.transaction(() => records.consume(input.transcript.pairingCeremonyUid, signature(3), signature(4))).immediate()).toThrow();
    db.transaction(() => records.approve(input.transcript.pairingCeremonyUid, signature(5))).immediate();
    db.transaction(() => records.consume(input.transcript.pairingCeremonyUid, signature(3), signature(4))).immediate();
    expect(records.read(input.transcript.pairingCeremonyUid)?.state).toBe("consumed");
    expect(() => db.transaction(() => records.terminate(input.transcript.pairingCeremonyUid, "cancelled")).immediate()).toThrow();
    db.close(false);
  });

  test("rolls back failed caller transaction and refuses tampered transcript", () => {
    const db = setup();
    const records = new DurablePairingRecords(db, () => new Date(150_000));
    const input = accepted();
    expect(() => db.transaction(() => {
      records.insertAccepted(input);
      throw new Error("ceremony consume failed");
    }).immediate()).toThrow("ceremony consume failed");
    expect(records.read(input.transcript.pairingCeremonyUid)).toBeUndefined();
    db.transaction(() => records.insertAccepted(input)).immediate();
    db.query("UPDATE pairing_records SET transcript = ? WHERE pairing_ceremony_uid = ?")
      .run(new Uint8Array([1]), input.transcript.pairingCeremonyUid);
    expect(() => records.read(input.transcript.pairingCeremonyUid)).toThrow("invalid");
    db.close(false);
  });

  test("retains at most 128 records without eviction", () => {
    const db = setup();
    const records = new DurablePairingRecords(db, () => new Date(150_000));
    for (let i = 0; i < 128; i += 1) {
      const input = accepted(transportTestUid("prc", i + 10));
      input.claimDigest[0] = i & 0xff;
      db.transaction(() => records.insertAccepted(input)).immediate();
    }
    const extra = accepted(transportTestUid("prc", 999));
    expect(() => db.transaction(() => records.insertAccepted(extra)).immediate()).toThrow("capacity");
    db.close(false);
  });

  test("rejects noncanonical or unknown bytes before approval and terminal retained content", () => {
    const db = setup();
    try {
      const records = new DurablePairingRecords(db, () => new Date(150_000));
      const input = accepted();
      const uid = input.transcript.pairingCeremonyUid;
      db.transaction(() => records.insertAccepted(input)).immediate();
      const original = (db.query("SELECT transcript FROM pairing_records").get() as { transcript: Uint8Array }).transcript;
      for (const suffix of [new Uint8Array([0xa2, 0x06, 0x01, 0x78]), new Uint8Array([0x08, 0x01])]) {
        const changed = new Uint8Array([...original, ...suffix]);
        db.query("UPDATE pairing_records SET transcript = ?").run(changed);
        expect(() => records.read(uid)).toThrow();
        expect(() => db.transaction(() => records.approve(uid, signature(9))).immediate()).toThrow();
      }
      db.query("UPDATE pairing_records SET transcript = ?, state_ref = 'cancelled'").run(original);
      expect(() => records.read(uid)).toThrow("retains transcript");
    } finally { db.close(false); }
  });

  test("refuses expired approval, clock rollback and premature expiry", () => {
    const db = setup();
    let now = new Date(150_000);
    try {
      const records = new DurablePairingRecords(db, () => now);
      const input = accepted();
      const uid = input.transcript.pairingCeremonyUid;
      db.transaction(() => records.insertAccepted(input)).immediate();
      expect(() => db.transaction(() => records.terminate(uid, "expired")).immediate()).toThrow("has not expired");
      expect(() => db.transaction(() => records.approve(uid, signature(9), {
        notBeforeMs: 150_001, expiresAtMs: 180_000,
      })).immediate()).toThrow("approval window");
      expect(() => db.transaction(() => records.approve(uid, signature(9), {
        notBeforeMs: 140_000, expiresAtMs: 150_000,
      })).immediate()).toThrow("approval window");
      expect(records.read(uid)?.state).toBe("awaiting-approval");
      now = new Date(50_000);
      expect(() => db.transaction(() => records.approve(uid, signature(9))).immediate()).toThrow("expired");
      now = new Date(200_000);
      expect(() => db.transaction(() => records.approve(uid, signature(9))).immediate()).toThrow("expired");
      db.transaction(() => records.terminate(uid, "expired")).immediate();
      expect(records.read(uid)?.transcript).toBeUndefined();
    } finally { db.close(false); }
  });

  test("refuses an altered schema instead of accepting a lookalike table", () => {
    const db = setup();
    try {
      const records = new DurablePairingRecords(db);
      records.validateStored();
      db.exec("ALTER TABLE pairing_records ADD COLUMN unexpected TEXT");
      expect(() => records.validateStored()).toThrow("schema is invalid");
    } finally { db.close(false); }
  });
});

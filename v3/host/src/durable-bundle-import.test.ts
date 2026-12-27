import { afterEach, describe, expect, test } from "bun:test";
import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BundleManifestSchema, BundleSignatureSchema } from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { DeleteSpaceRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import { ParticipantSchema, SpaceSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ThreadSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  materializeVerifiedBundleImportPlan,
  parseAndVerifySignedBundle,
  planBundleImportAfterSignerTrust,
} from "../../shared/ts/bundle-container.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

type Fixture = {
  manifest_canonical_hex: string;
  signed_prefix_through_body_hex: string;
  signature_hex: string;
  restoration_import_commit_at_hex: string;
};

const fixture = await Bun.file(new URL(
  "../../conformance/fixtures/v1/storage-bundle-records.json",
  import.meta.url,
)).json() as Fixture;
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function repository(): DurableSpaceLedgerRepository {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-bundle-import-"));
  directories.push(directory);
  return new DurableSpaceLedgerRepository(join(directory, "ledger.sqlite3"));
}

function parsedFixture() {
  const manifest = fromBinary(BundleManifestSchema, Uint8Array.fromHex(fixture.manifest_canonical_hex));
  const signature = canonicalProtoBytes(BundleSignatureSchema, create(BundleSignatureSchema, {
    algorithm: manifest.exportingHostKey!.algorithm,
    signingKeyFingerprintSha256: publicSigningKeyFingerprint(manifest.exportingHostKey!),
    signature: Uint8Array.fromHex(fixture.signature_hex),
  }));
  return parseAndVerifySignedBundle(Buffer.concat([
    Uint8Array.fromHex(fixture.signed_prefix_through_body_hex),
    encodeVarint(signature.length), signature,
  ]));
}

describe("atomic durable Bundle restoration", () => {
  const limits = { maxArtifactBytes: 1_000_000n, quotaBytes: 10_000_000n };
  test("inserts preserved projections and two contiguous replay histories", () => {
    const parsed = parsedFixture();
    const importedAt = fromBinary(TimestampSchema, Uint8Array.fromHex(fixture.restoration_import_commit_at_hex));
    const plan = planBundleImportAfterSignerTrust(parsed, importedAt);
    const materialized = materializeVerifiedBundleImportPlan(plan);
    const expected = materialized.records;
    const store = repository();
    const result = store.importBundleAtomically(plan, limits);

    expect(result.space.spaceUid).toBe(parsed.manifest.spaceUid);
    expect(store.snapshot(parsed.manifest.spaceUid).participants).toEqual(expected.participants);
    expect(store.replay(parsed.manifest.spaceUid).map((event) => event.seq)).toEqual(
      materialized.restoration.conversation.map((_, index) => BigInt(index + 1)),
    );
    expect(store.replayMemoryPage(parsed.manifest.spaceUid, 1n, 1_000).map((event) => event.seq)).toEqual(
      materialized.restoration.memory.map((_, index) => BigInt(index + 1)),
    );
    expect(store.queryMemory(parsed.manifest.spaceUid, {
      includeArchived: true, includeSuperseded: true,
    }).entries).toHaveLength(expected.memories.length);
    expect(store.listArtifacts(parsed.manifest.spaceUid, { includeArchived: true }).artifacts)
      .toHaveLength(expected.artifacts.length);
    store.close();
  });

  test("reserves live and tombstoned space uids without partial mutation", () => {
    const parsed = parsedFixture();
    const importedAt = fromBinary(TimestampSchema, Uint8Array.fromHex(fixture.restoration_import_commit_at_hex));
    const plan = planBundleImportAfterSignerTrust(parsed, importedAt);
    const store = repository();
    store.importBundleAtomically(plan, limits);
    expect(() => store.importBundleAtomically(plan, limits))
      .toThrow("space_uid already exists");
    expect(store.listSpaces()).toHaveLength(1);
    store.close();

    const tombstoned = repository();
    const expected = materializeVerifiedBundleImportPlan(plan).records;
    const creator = expected.participants.find((participant) =>
      participant.participantUid === expected.space.createdByParticipantUid
    )!;
    const defaultThread = expected.threads.find((thread) =>
      thread.threadUid === expected.space.defaultThreadUid
    )!;
    tombstoned.createSpace({ space: expected.space, creator, defaultThread });
    const deletedAt = new Date("2026-07-15T00:00:00Z");
    tombstoned.updateSpace(parsed.manifest.spaceUid, { archive: true }, creator.participantUid, deletedAt);
    const request = create(DeleteSpaceRequestSchema, {
      spaceUid: parsed.manifest.spaceUid,
      idempotencyKey: "delete-fixture",
    });
    tombstoned.deleteSpaceIdempotent(parsed.manifest.spaceUid, deletedAt, {
      principalUid: "pri_bundle_import_test",
      method: "spaces.v1.SpaceService.DeleteSpace",
      key: "delete-fixture",
      requestBytes: toBinary(DeleteSpaceRequestSchema, request),
    });
    expect(tombstoned.listSpaces()).toHaveLength(0);
    expect(() => tombstoned.importBundleAtomically(plan, limits)).toThrow("space_uid already exists");
    expect(tombstoned.listSpaces()).toHaveLength(0);
    tombstoned.close();
  });

  test("enforces import quota and rolls back a late global identity collision", () => {
    const parsed = parsedFixture();
    const importedAt = fromBinary(TimestampSchema, Uint8Array.fromHex(fixture.restoration_import_commit_at_hex));
    const plan = planBundleImportAfterSignerTrust(parsed, importedAt);
    const expected = materializeVerifiedBundleImportPlan(plan).records;

    const quotaStore = repository();
    expect(() => quotaStore.importBundleAtomically(plan, {
      maxArtifactBytes: 1_000_000n,
      quotaBytes: 1n,
    })).toThrow("artifact quota is exhausted");
    expect(quotaStore.findSpace(expected.space.spaceUid)).toBeUndefined();
    quotaStore.close();

    const collisionStore = repository();
    const originalCreator = expected.participants.find((participant) =>
      participant.participantUid === expected.space.createdByParticipantUid
    )!;
    const originalThread = expected.threads.find((thread) =>
      thread.threadUid === expected.space.defaultThreadUid
    )!;
    const creator = clone(ParticipantSchema, originalCreator);
    creator.displayName = "Divergent local identity";
    const space = clone(SpaceSchema, expected.space);
    space.spaceUid = "spc_018f0e7e2a0b7cc09f3b4d5e6f7083aa";
    space.defaultThreadUid = "thr_018f0e7e2a0b7cc09f3b4d5e6f7083ab";
    const thread = clone(ThreadSchema, originalThread);
    thread.spaceUid = space.spaceUid;
    thread.threadUid = space.defaultThreadUid;
    collisionStore.createSpace({ space, creator, defaultThread: thread });
    expect(() => collisionStore.importBundleAtomically(plan, limits))
      .toThrow("participant identity is immutable");
    expect(collisionStore.findSpace(expected.space.spaceUid)).toBeUndefined();
    expect(collisionStore.listSpaces().map((value) => value.spaceUid)).toEqual([space.spaceUid]);
    collisionStore.close();
  });
});

function encodeVarint(value: number): Uint8Array {
  const result: number[] = [];
  do {
    let byte = value & 0x7f;
    value = Math.floor(value / 128);
    if (value !== 0) byte |= 0x80;
    result.push(byte);
  } while (value !== 0);
  return Uint8Array.from(result);
}

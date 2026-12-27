import { describe, expect, test } from "bun:test";
import { clone, create, fromBinary } from "@bufbuild/protobuf";
import { generateKeyPairSync, sign } from "node:crypto";

import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  BundleManifestSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  BundleSignatureSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";
import {
  bundleSigningPayload,
  encodeSignedBundle,
  encodeSignedBundleToSink,
  materializeVerifiedBundleImportPlan,
  parseAndVerifySignedBundle,
  parseAndVerifySignedBundleFromSource,
  planBundleImportAfterSignerTrust,
  type ParsedSignedBundle,
  type VerifiedBundleImportPlan,
} from "./bundle-container.ts";

type Fixture = {
  manifest_space_uid: string;
  manifest_canonical_hex: string;
  signed_prefix_through_body_hex: string;
  signing_payload_hex: string;
  signature_hex: string;
  restoration_import_commit_at_hex: string;
  records: Array<{ kind: number; canonical_hex: string }>;
};

const fixture = await Bun.file(new URL(
  "../../conformance/fixtures/v1/storage-bundle-records.json",
  import.meta.url,
)).json() as Fixture;

function completeBundle(): Uint8Array {
  const manifest = fromBinary(BundleManifestSchema, Uint8Array.fromHex(fixture.manifest_canonical_hex));
  const signature = canonicalProtoBytes(BundleSignatureSchema, create(BundleSignatureSchema, {
    algorithm: manifest.exportingHostKey!.algorithm,
    signingKeyFingerprintSha256: publicSigningKeyFingerprint(manifest.exportingHostKey!),
    signature: Uint8Array.fromHex(fixture.signature_hex),
  }));
  return Buffer.concat([
    Uint8Array.fromHex(fixture.signed_prefix_through_body_hex),
    encodeVarint(signature.length),
    signature,
  ]);
}

describe("signed Bundle container", () => {
  test("strictly parses and verifies the canonical cross-language fixture", () => {
    const bundle = completeBundle();
    const parsed = parseAndVerifySignedBundle(bundle);
    expect(parsed.manifest.spaceUid).toBe(fixture.manifest_space_uid);
    expect(parsed.recordCount).toBe(parsed.manifest.records.length);
    const prefix = Uint8Array.fromHex(fixture.signed_prefix_through_body_hex);
    expect(Buffer.from(bundleSigningPayload(prefix)).toString("hex")).toBe(fixture.signing_payload_hex);
  });

  test("rejects body/signature tampering and non-minimal lengths", () => {
    const bodyTamper = completeBundle();
    const prefixLength = fixture.signed_prefix_through_body_hex.length / 2;
    bodyTamper[prefixLength - 1] = bodyTamper[prefixLength - 1]! ^ 1;
    expect(() => parseAndVerifySignedBundle(bodyTamper)).toThrow("BUNDLE_SIGNATURE");
    const signatureTamper = completeBundle();
    signatureTamper[signatureTamper.length - 1] = signatureTamper[signatureTamper.length - 1]! ^ 1;
    expect(() => parseAndVerifySignedBundle(signatureTamper)).toThrow("BUNDLE_SIGNATURE");

    const canonical = completeBundle();
    const nonMinimal = Buffer.concat([
      canonical.subarray(0, 5),
      Uint8Array.of((canonical[5] ?? 0) | 0x80, 0),
      canonical.subarray(6),
    ]);
    expect(() => parseAndVerifySignedBundle(nonMinimal)).toThrow("NON_MINIMAL_VARINT");
  });

  test("runtime provenance rejects forged plans and snapshots verified bytes", () => {
    const source = completeBundle();
    const parsed = parseAndVerifySignedBundle(source);
    const exposed = parsed.manifest;
    exposed.spaceUid = "spc_attacker";
    source.fill(0);
    const importedAt = fromBinary(
      TimestampSchema,
      Uint8Array.fromHex(fixture.restoration_import_commit_at_hex),
    );
    const plan = planBundleImportAfterSignerTrust(parsed, importedAt);
    expect(materializeVerifiedBundleImportPlan(plan).records.space.spaceUid)
      .toBe(fixture.manifest_space_uid);
    expect(() => planBundleImportAfterSignerTrust({} as ParsedSignedBundle, importedAt))
      .toThrow("not produced by signature verification");
    expect(() => materializeVerifiedBundleImportPlan({} as VerifiedBundleImportPlan))
      .toThrow("not verified");
  });

  test("round-trips an ephemeral test-only P-256 Host signature", () => {
    const manifest = fromBinary(BundleManifestSchema, Uint8Array.fromHex(fixture.manifest_canonical_hex));
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" });
    const x = Buffer.from(jwk.x!, "base64url");
    const y = Buffer.from(jwk.y!, "base64url");
    manifest.exportingHostKey = create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.P256_SHA256,
      publicKey: Buffer.concat([Uint8Array.of(4), x, y]),
    });
    const records = fixture.records.map((record) => ({
      kind: record.kind as Kind,
      bytes: Uint8Array.fromHex(record.canonical_hex),
    }));
    const bundle = encodeSignedBundle(manifest, records, (_key, payload) =>
      sign("sha256", payload, { key: privateKey, dsaEncoding: "ieee-p1363" })
    );
    const parsed = parseAndVerifySignedBundle(bundle);
    expect(parsed.manifest.exportingHostKey?.algorithm).toBe(SigningAlgorithm.P256_SHA256);

    const wrong = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    expect(() => encodeSignedBundle(clone(BundleManifestSchema, manifest), records, (_key, payload) =>
      sign("sha256", payload, { key: wrong, dsaEncoding: "ieee-p1363" })
    )).toThrow("SIGNING_PROVIDER_MISMATCH");
  });

  test("stage-backed parsing and encoding preserve exact bytes with bounded I/O", () => {
    const fixtureBytes = completeBundle();
    let maxRead = 0;
    const parsed = parseAndVerifySignedBundleFromSource({
      sizeBytes: BigInt(fixtureBytes.byteLength),
      read(offset, length) {
        maxRead = Math.max(maxRead, length);
        const start = Number(offset);
        return fixtureBytes.subarray(start, start + length);
      },
    });
    planBundleImportAfterSignerTrust(parsed, fromBinary(
      TimestampSchema,
      Uint8Array.fromHex(fixture.restoration_import_commit_at_hex),
    ));
    expect(maxRead).toBeLessThanOrEqual(65_536);

    const manifest = fromBinary(BundleManifestSchema, Uint8Array.fromHex(fixture.manifest_canonical_hex));
    const pair = generateKeyPairSync("ed25519");
    const der = pair.publicKey.export({ type: "spki", format: "der" });
    manifest.exportingHostKey = create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(der.subarray(der.byteLength - 32)),
    });
    const records = fixture.records.map((record) => ({
      kind: record.kind as Kind,
      bytes: Uint8Array.fromHex(record.canonical_hex),
    }));
    const signer = (_key: unknown, payload: Uint8Array) => sign(null, payload, pair.privateKey);
    const expected = encodeSignedBundle(manifest, records, signer);
    const chunks: Uint8Array[] = [];
    let maxAppend = 0;
    const result = encodeSignedBundleToSink(
      manifest,
      records.map((record) => ({
        kind: record.kind,
        sizeBytes: BigInt(record.bytes.byteLength),
        read(offset, length) {
          const start = Number(offset);
          return record.bytes.subarray(start, start + length);
        },
      })),
      { append(bytes) { maxAppend = Math.max(maxAppend, bytes.byteLength); chunks.push(new Uint8Array(bytes)); } },
      signer,
    );
    const actual = Buffer.concat(chunks);
    expect(actual).toEqual(Buffer.from(expected));
    expect(result.sizeBytes).toBe(BigInt(expected.byteLength));
    expect(maxAppend).toBeLessThanOrEqual(65_536);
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

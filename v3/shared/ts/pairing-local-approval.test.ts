import { expect, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import fixture from "../../conformance/fixtures/v1/pairing-local-approval.json";
import { pairingLocalApprovalDigest } from "./pairing-local-approval.ts";

function inputs() {
  return {
    displayedTranscriptDigest: Buffer.from(fixture.transcriptDigestHex, "hex"),
    challengeNonce: Buffer.from(fixture.challengeNonceHex, "hex"),
    issuedAt: create(TimestampSchema, { seconds: BigInt(fixture.issuedAt.seconds), nanos: fixture.issuedAt.nanos }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(fixture.expiresAt.seconds), nanos: fixture.expiresAt.nanos }),
  };
}

test("local approval digest matches independently encoded timestamp vector and binds each field", () => {
  const input = inputs();
  expect(Buffer.from(pairingLocalApprovalDigest(input)).toString("hex")).toBe(fixture.approvalDigestHex);
  for (const edge of fixture.edgeVectors) {
    const changed = inputs();
    changed.issuedAt = create(TimestampSchema, { seconds: BigInt(edge.issuedAt.seconds), nanos: edge.issuedAt.nanos });
    changed.expiresAt = create(TimestampSchema, { seconds: BigInt(edge.expiresAt.seconds), nanos: edge.expiresAt.nanos });
    expect(Buffer.from(pairingLocalApprovalDigest(changed)).toString("hex")).toBe(edge.approvalDigestHex);
  }
  for (const field of ["displayedTranscriptDigest", "challengeNonce"] as const) {
    const changed = inputs(); changed[field][0] = changed[field][0]! ^ 1;
    expect(pairingLocalApprovalDigest(changed)).not.toEqual(pairingLocalApprovalDigest(input));
  }
  for (const field of ["issuedAt", "expiresAt"] as const) {
    const changed = inputs(); changed[field].nanos++;
    expect(pairingLocalApprovalDigest(changed)).not.toEqual(pairingLocalApprovalDigest(input));
  }
});

test("refuses invalid lengths, noncanonical timestamp fields and nonpositive windows", () => {
  for (const field of ["displayedTranscriptDigest", "challengeNonce"] as const) {
    expect(() => pairingLocalApprovalDigest({ ...inputs(), [field]: new Uint8Array(31) })).toThrow();
  }
  for (const nanos of [-1, 1_000_000_000, 0.5]) {
    const input = inputs(); input.issuedAt.nanos = nanos;
    expect(() => pairingLocalApprovalDigest(input)).toThrow();
  }
  const input = inputs(); input.expiresAt = input.issuedAt;
  expect(() => pairingLocalApprovalDigest(input)).toThrow();
  const unknown = inputs();
  unknown.issuedAt = fromBinary(TimestampSchema, Buffer.concat([
    Buffer.from(fixture.canonicalIssuedAtHex, "hex"), Buffer.from([0x18, 0x01]),
  ]));
  expect(() => pairingLocalApprovalDigest(unknown)).toThrow();
  const overflow = inputs(); overflow.expiresAt.seconds = 253_402_300_800n;
  expect(() => pairingLocalApprovalDigest(overflow)).toThrow();
});

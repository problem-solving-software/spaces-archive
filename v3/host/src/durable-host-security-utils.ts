import { clone } from "@bufbuild/protobuf";
import { create } from "@bufbuild/protobuf";
import { fromBinary } from "@bufbuild/protobuf";
import { toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { PreparedAutonomyApprovalProof } from "./autonomy-approval.ts";
import type { VerifiedAutonomyApprovalReceipt } from "./autonomy-approval.ts";
import type { PreparedGrantApprovalProof } from "./grant-approval.ts";
import type { VerifiedGrantApprovalReceipt } from "./grant-approval.ts";
import { validUid } from "./host-router.ts";
import type { PrincipalAuthorizationChangeKind } from "./principal-authorization-feed.ts";
import type { HostKeyProtection } from "./durable-host-security-types.ts";

export type SQLiteBlob = Uint8Array;

export interface IdentityRow {
  readonly host_uid: string;
  readonly active_key_handle: string;
  readonly active_public_key: SQLiteBlob;
  readonly active_fingerprint: SQLiteBlob;
  readonly protection_ref: string;
}

export interface PrincipalAuthorizationHeadRow {
  readonly host_uid: string;
  readonly last_seq: number;
  readonly last_digest_sha256: SQLiteBlob;
}

export interface PrincipalAuthorizationChangeRow {
  readonly seq: number;
  readonly host_uid: string;
  readonly principal_uid: string;
  readonly principal_message: SQLiteBlob;
  readonly local_owner: number;
  readonly disabled_at_ms: number | null;
  readonly kind: string;
  readonly previous_digest_sha256: SQLiteBlob;
  readonly row_digest_sha256: SQLiteBlob;
  readonly committed_at_ms: number;
}

export class HostSecurityInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostSecurityInvariantError";
  }
}

export function timestamp(date: Date) {
  const milliseconds = date.getTime();
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function dateFromTimestamp(value: ReturnType<typeof timestamp>): Date {
  const milliseconds = Number(value.seconds) * 1_000 + value.nanos / 1_000_000;
  const date = new Date(milliseconds);
  requireDate(date, "stored timestamp");
  return date;
}

export function requireDate(date: Date, label: string): void {
  if (!Number.isFinite(date.getTime())) throw new HostSecurityInvariantError(`${label} is invalid`);
}

export function requireDisplayName(value: string, label: string): void {
  if (value.trim().length === 0) throw new HostSecurityInvariantError(`${label} is empty`);
}

export function requireTypedUid(value: string, prefix: string): void {
  if (!validUid(value, prefix)) {
    throw new HostSecurityInvariantError(`${prefix}_uid is invalid`);
  }
}

export function validateSigningKey(key: PublicSigningKey): void {
  const expectedLength = key.algorithm === SigningAlgorithm.ED25519
    ? 32
    : key.algorithm === SigningAlgorithm.P256_SHA256
    ? 65
    : 0;
  if (key.publicKey.byteLength !== expectedLength) {
    throw new HostSecurityInvariantError("public signing key is not canonical");
  }
  if (
    key.algorithm === SigningAlgorithm.P256_SHA256 &&
    key.publicKey[0] !== 0x04
  ) {
    throw new HostSecurityInvariantError("P-256 public key is not uncompressed SEC1");
  }
}

export function parseProtection(value: string): HostKeyProtection {
  if (
    value !== "secure-enclave" &&
    value !== "keychain" &&
    value !== "test-only-memory"
  ) {
    throw new HostSecurityInvariantError("Host key protection class is invalid");
  }
  return value;
}

export function messageBytes<Schema extends Parameters<typeof toBinary>[0]>(
  schema: Schema,
  message: Parameters<typeof toBinary<Schema>>[1],
): Uint8Array {
  return toBinary(schema, message, { writeUnknownFields: false });
}

export function securityApprovalRevisionSha256(
  purpose: "grant" | "autonomy",
  clientBytes: Uint8Array,
  principalBytes: Uint8Array,
  prepared: PreparedAutonomyApprovalProof | PreparedGrantApprovalProof,
): Uint8Array {
  const hash = createHash("sha256");
  hash.update(`spaces.v1/${purpose}-approval-security-revision/1`);
  hash.update(Uint8Array.of(0));
  for (const component of [
    clientBytes,
    principalBytes,
    prepared.approvalDigestSha256,
    prepared.subjectDigestSha256,
  ]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

export function requirePrincipalAuthorizationChangeKind(
  value: string,
): PrincipalAuthorizationChangeKind {
  if (value !== "created" && value !== "disabled") {
    throw new HostSecurityInvariantError("Principal authorization change kind is invalid");
  }
  return value;
}

export function requirePrincipalKeyHistoryKind(
  value: string,
): "baseline" | "added" | "removed" {
  if (value !== "baseline" && value !== "added" && value !== "removed") {
    throw new HostSecurityInvariantError(
      "Principal key history kind is invalid",
    );
  }
  return value;
}

export function principalKeyHistoryDigestSha256(input: {
  readonly seq: number;
  readonly principalUid: string;
  readonly principalBytes: Uint8Array;
  readonly kind: "baseline" | "added" | "removed";
  readonly fingerprintHex: string | undefined;
  readonly previousDigest: Uint8Array;
  readonly committedAtMs: number;
}): Uint8Array {
  const hash = createHash("sha256");
  hash.update("spaces.v1/principal-key-history/1");
  hash.update(Uint8Array.of(0));
  for (const component of [
    input.seq.toString(),
    input.principalUid,
    input.kind,
    input.fingerprintHex ?? "",
    input.committedAtMs.toString(),
  ]) {
    const bytes = Buffer.from(component, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.byteLength));
    hash.update(length);
    hash.update(bytes);
  }
  for (const component of [
    input.principalBytes,
    input.previousDigest,
  ]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

export function principalKeysBytes(principal: Principal): Uint8Array {
  return messageBytes(
    PrincipalSchema,
    create(PrincipalSchema, {
      keys: principal.keys.map((key) => clone(PrincipalKeySchema, key)),
    }),
  );
}

export function canonicalSecuritySql(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim().replace(/;$/, "");
}

export function cloneApprovalReceipt(
  receipt: VerifiedAutonomyApprovalReceipt,
): VerifiedAutonomyApprovalReceipt {
  return {
    ...receipt,
    approvalDigestSha256: new Uint8Array(receipt.approvalDigestSha256),
    subjectDigestSha256: new Uint8Array(receipt.subjectDigestSha256),
    challengeNonceSha256: new Uint8Array(receipt.challengeNonceSha256),
    securityRevisionSha256: new Uint8Array(receipt.securityRevisionSha256),
  };
}

export function cloneGrantApprovalReceipt(
  receipt: VerifiedGrantApprovalReceipt,
): VerifiedGrantApprovalReceipt {
  return {
    ...receipt,
    approvalDigestSha256: new Uint8Array(receipt.approvalDigestSha256),
    subjectDigestSha256: new Uint8Array(receipt.subjectDigestSha256),
    challengeNonceSha256: new Uint8Array(receipt.challengeNonceSha256),
    securityRevisionSha256: new Uint8Array(receipt.securityRevisionSha256),
  };
}

export function parseMessage<Schema extends Parameters<typeof fromBinary>[0]>(
  schema: Schema,
  bytes: Uint8Array,
): ReturnType<typeof fromBinary<Schema>> {
  try {
    return fromBinary(schema, bytes, { readUnknownFields: false });
  } catch {
    throw new HostSecurityInvariantError("stored generated security message is invalid");
  }
}

export function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function bytesFromHex(value: string): Uint8Array {
  requireFingerprintHex(value);
  return new Uint8Array(Buffer.from(value, "hex"));
}

export function requireFingerprintHex(value: string): void {
  if (!isFingerprintHex(value)) {
    throw new HostSecurityInvariantError("fingerprint must be 32-byte lowercase hex");
  }
}

export function isFingerprintHex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

export function normalizeSecurityError(error: unknown): HostSecurityInvariantError {
  return error instanceof HostSecurityInvariantError
    ? error
    : new HostSecurityInvariantError(
      error instanceof Error ? error.message : "durable Host security operation failed",
    );
}

import { ApprovePairingRequestSchema, type ApprovePairingRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { fromBinary } from "@bufbuild/protobuf";
import { PairingTranscriptSchema, type PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { pairingTranscriptSigningMaterial } from "../../shared/ts/pairing-signatures.ts";
import { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { validUid } from "./host-router-helpers-misc.ts";

const MAX_DATE = 253_402_300_799_999n;
const MAX_QR = 65_535;
const fail = (): never => { throw new NativeHostBridgeError("malformed"); };
const handle = (value: bigint): bigint => value === 0n ? fail() : value;
const digest = (value: Uint8Array): Uint8Array => value.length === 32 ? new Uint8Array(value) : fail();

export type PairingNextEvent =
  | { readonly tag: "none" }
  | { readonly tag: "approval"; readonly connection: bigint; readonly request: bigint; readonly approval: ApprovePairingRequest }
  | { readonly tag: "begin"; readonly connection: bigint; readonly request: bigint; readonly ttlMs: number; readonly peerDigest: Uint8Array; readonly approvalPublicKey: Uint8Array }
  | { readonly tag: "closed"; readonly connection: bigint };

export function encodePairingNextEvent(event: PairingNextEvent): Uint8Array {
  const writer = new BodyWriter();
  if (event.tag === "none") { writer.uint8(0); return writer.finish(); }
  if (event.tag === "closed") { writer.uint8(2); writer.uint64(handle(event.connection)); return writer.finish(); }
  if (event.tag === "approval") {
    writer.uint8(3); writer.uint64(handle(event.connection)); writer.uint64(handle(event.request));
    let bytes: Uint8Array;
    try { bytes = canonicalApproval(event.approval); } catch { return fail(); }
    if (bytes.length < 1 || bytes.length > 4096) fail();
    writer.bytes(bytes, 4096); return writer.finish();
  }
  writer.uint8(1); writer.uint64(handle(event.connection)); writer.uint64(handle(event.request));
  if (!Number.isInteger(event.ttlMs) || event.ttlMs < 1 || event.ttlMs > 600_000) fail();
  writer.uint32(event.ttlMs); writer.bytes(digest(event.peerDigest), 32);
  if (event.approvalPublicKey.length !== 65 || event.approvalPublicKey[0] !== 4) fail();
  writer.bytes(event.approvalPublicKey, 65); return writer.finish();
}

export function decodePairingNextEvent(body: Uint8Array): PairingNextEvent {
  const reader = new BodyReader(body); const tag = reader.uint8();
  if (tag === 0) { reader.requireEnd(); return { tag: "none" }; }
  if (tag === 2) { const connection = handle(reader.uint64()); reader.requireEnd(); return { tag: "closed", connection }; }
  if (tag === 3) {
    const connection = handle(reader.uint64()); const request = handle(reader.uint64());
    const bytes = reader.bytes(4096); reader.requireEnd();
    if (bytes.length === 0) fail();
    try {
      const approval = fromBinary(ApprovePairingRequestSchema, bytes);
      if (!Buffer.from(bytes).equals(canonicalApproval(approval))) return fail();
      return { tag: "approval", connection, request, approval };
    } catch { return fail(); }
  }
  if (tag !== 1) fail();
  const connection = handle(reader.uint64()); const request = handle(reader.uint64()); const ttlMs = reader.uint32();
  if (ttlMs < 1 || ttlMs > 600_000) fail();
  const peerDigest = digest(reader.bytes(32)); const approvalPublicKey = reader.bytes(65);
  if (approvalPublicKey.length !== 65 || approvalPublicKey[0] !== 4) fail();
  reader.requireEnd(); return { tag: "begin", connection, request, ttlMs, peerDigest, approvalPublicKey };
}

export interface PairingIssueRequest { readonly connection: bigint; readonly request: bigint; readonly ceremonyUid: string; readonly expiresAtMs: bigint; }
export function encodePairingIssueRequest(value: PairingIssueRequest): Uint8Array {
  const writer = new BodyWriter(); writer.uint64(handle(value.connection)); writer.uint64(handle(value.request));
  if (!validUid(value.ceremonyUid, "prc") || value.expiresAtMs < 1n || value.expiresAtMs > MAX_DATE) fail();
  writer.text(value.ceremonyUid, 36); writer.uint64(value.expiresAtMs); return writer.finish();
}
export function decodePairingIssueRequest(body: Uint8Array): PairingIssueRequest {
  const reader = new BodyReader(body); const connection = handle(reader.uint64()); const request = handle(reader.uint64());
  const ceremonyUid = reader.text(36); const expiresAtMs = reader.uint64();
  if (!validUid(ceremonyUid, "prc") || expiresAtMs < 1n || expiresAtMs > MAX_DATE) fail();
  reader.requireEnd(); return { connection, request, ceremonyUid, expiresAtMs };
}

export interface PairingQrDelivery { readonly connection: bigint; readonly request: bigint; readonly payload: Uint8Array; }
export function encodePairingQrDelivery(value: PairingQrDelivery): Uint8Array {
  const writer = new BodyWriter(); writer.uint64(handle(value.connection)); writer.uint64(handle(value.request));
  if (value.payload.length < 1 || value.payload.length > MAX_QR) fail();
  writer.bytes(value.payload, MAX_QR); return writer.finish();
}
export function decodePairingQrDelivery(body: Uint8Array): PairingQrDelivery {
  const reader = new BodyReader(body); const connection = handle(reader.uint64()); const request = handle(reader.uint64()); const payload = reader.bytes(MAX_QR);
  if (payload.length < 1) fail(); reader.requireEnd(); return { connection, request, payload };
}

export const encodePairingConnectionHandle = (value: bigint): Uint8Array => { const writer = new BodyWriter(); writer.uint64(handle(value)); return writer.finish(); };
export const decodePairingConnectionHandle = (body: Uint8Array): bigint => { const reader = new BodyReader(body); const value = handle(reader.uint64()); reader.requireEnd(); return value; };
export const encodePairingChallengeDigest = (value: Uint8Array): Uint8Array => digest(value);
export const decodePairingChallengeDigest = (body: Uint8Array): Uint8Array => digest(body);


export interface PairingTranscriptBinding { readonly connection: bigint; readonly transcript: PairingTranscript; }
export function encodePairingTranscriptBinding(value: PairingTranscriptBinding): Uint8Array {
  const writer = new BodyWriter(); writer.uint64(handle(value.connection));
  let bytes: Uint8Array;
  try { bytes = pairingTranscriptSigningMaterial(value.transcript).canonicalTranscript; } catch { return fail(); }
  if (bytes.length < 1 || bytes.length > 16_384) fail();
  writer.bytes(bytes, 16_384); return writer.finish();
}
export function decodePairingTranscriptBinding(body: Uint8Array): PairingTranscriptBinding {
  const reader = new BodyReader(body); const connection = handle(reader.uint64());
  const bytes = reader.bytes(16_384); reader.requireEnd();
  if (bytes.length === 0) fail();
  try {
    const transcript = fromBinary(PairingTranscriptSchema, bytes);
    const canonical = pairingTranscriptSigningMaterial(transcript).canonicalTranscript;
    if (!Buffer.from(bytes).equals(canonical)) return fail();
    return { connection, transcript };
  } catch { return fail(); }
}


export interface PairingApprovalCompletion { readonly connection: bigint; readonly request: bigint; readonly approved: boolean; }
export function encodePairingApprovalCompletion(value: PairingApprovalCompletion): Uint8Array {
  const writer = new BodyWriter(); writer.uint64(handle(value.connection)); writer.uint64(handle(value.request));
  if (typeof value.approved !== "boolean") fail();
  writer.uint8(value.approved ? 1 : 0); return writer.finish();
}
export function decodePairingApprovalCompletion(body: Uint8Array): PairingApprovalCompletion {
  const reader = new BodyReader(body); const connection = handle(reader.uint64()); const request = handle(reader.uint64());
  const approved = reader.uint8(); reader.requireEnd(); if (approved > 1) fail();
  return { connection, request, approved: approved === 1 };
}


function canonicalApproval(approval: ApprovePairingRequest): Uint8Array {
  for (const stamp of [approval.userPresence?.issuedAt, approval.userPresence?.expiresAt]) {
    if (stamp !== undefined && (stamp.seconds < -62_135_596_800n || stamp.seconds > 253_402_300_799n ||
        !Number.isInteger(stamp.nanos) || stamp.nanos < 0 || stamp.nanos >= 1_000_000_000)) fail();
  }
  return canonicalProtoBytes(ApprovePairingRequestSchema, approval);
}

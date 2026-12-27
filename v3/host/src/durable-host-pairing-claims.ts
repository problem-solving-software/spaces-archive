import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash, timingSafeEqual } from "node:crypto";
import type { SubmitPairingClaimRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { SubmitPairingClaimRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import type { PairingQrPayload, PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PairingTranscriptSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { verifyPairingClaimSignatures } from "../../shared/ts/pairing-claim-signatures.ts";
import { NOISE_PAIRING_SUITE, validatePairingEncryptionKeys } from "../../shared/ts/pairing-encryption-keys.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurablePairingRecords, type DurablePairingRecord } from "./durable-pairing-records.ts";
import { bytesEqual, requireDate } from "./durable-host-security-utils.ts";
import { validUid } from "./host-router.ts";
import { PairingClaimRateLimiter } from "./pairing-claim-rate-limit.ts";

const MAX_CLAIM_BYTES = 16 * 1024;

export class PairingClaimRefusedError extends Error {}
export class PairingClaimReplayError extends PairingClaimRefusedError {}

/** Host-created facts for one BeginPairing ceremony. Never construct this from claim input.
 * qrPayload is the canonical public QR projection with claimToken cleared after display.
 * The local controller must provide current Host/owner identity and retain its private challenge.
 */
export type HostPairingClaimContext = Readonly<{
  qrPayload: PairingQrPayload;
  claimTokenDigest: Uint8Array;
  clientUid: string;
  principalUid: string;
  participantUid: string;
  userPresenceChallengeSha256: Uint8Array;
  approvalMethodRef: string;
  createdAt: Date;
}>;

export type PairingClaimAdmission = Readonly<{
  transcript: PairingTranscript;
  record: DurablePairingRecord;
  retry: boolean;
}>;

/**
 * Validates and admits one pre-auth claim. A new record is inserted only when the caller has
 * already opened its SQLite transaction. Resolve context from live Begin custody on each call;
 * a cached snapshot is not authority. Consumed-token classification requires no live context.
 * This seam performs no approval, routing, or trust work.
 */
export class DurableHostPairingClaimAdmission {
  constructor(private readonly records: DurablePairingRecords, private readonly limiter = new PairingClaimRateLimiter(), private readonly clock: () => Date = () => new Date()) {}

  admit(input: SubmitPairingClaimRequest, resolveContext: () => HostPairingClaimContext, channelRef: string): PairingClaimAdmission {
    let budgetCharged = false;
    try {
      const claim = clone(SubmitPairingClaimRequestSchema, input);
      const canonical = canonicalProtoBytes(SubmitPairingClaimRequestSchema, claim);
      if (canonical.length > MAX_CLAIM_BYTES || !validUid(claim.pairingCeremonyUid, "prc") ||
          claim.claimToken.length < 16) refuse();
      const tokenDigest = sha256(claim.claimToken);
      const requestDigest = sha256(canonical);
      const existing = this.records.read(claim.pairingCeremonyUid);
      if (existing !== undefined && constantTimeEqual(existing.tokenDigest, tokenDigest) &&
          constantTimeEqual(existing.claimDigest, requestDigest)) {
        budgetCharged = true;
        if (!this.limiter.allowExactRetry(claim.pairingCeremonyUid)) refuse();
        if (existing.state === "consumed") throw new PairingClaimReplayError("PAIRING_TOKEN_REPLAYED");
        const now = this.clock();
        requireDate(now, "pairing clock");
        if (now < existing.createdAt || now >= existing.expiresAt ||
            !["awaiting-approval", "approved"].includes(existing.state) || existing.transcript === undefined) refuse();
        const context = resolveContext();
        if (context.qrPayload.pairingCeremonyUid !== claim.pairingCeremonyUid) refuse();
        return { transcript: existing.transcript, record: existing, retry: true };
      }
      budgetCharged = true;
      if (!this.limiter.allowInvalidAttempt(channelRef)) refuse();
      if (existing !== undefined) {
        if (constantTimeEqual(existing.tokenDigest, tokenDigest) && existing.state === "consumed") {
          throw new PairingClaimReplayError("PAIRING_TOKEN_REPLAYED");
        }
        refuse();
      }
      const context = resolveContext();
      validateClaim(claim, context);
      const now = this.clock();
      requireDate(now, "pairing clock");
      if (now < context.createdAt) refuse();
      const transcript = createTranscript(claim, context);
      // insertAccepted checks expiry again using the security store clock in this transaction.
      this.records.insertAccepted({ tokenDigest, claimDigest: requestDigest, transcript });
      const record = this.records.read(claim.pairingCeremonyUid);
      if (record?.transcript === undefined) refuse();
      return { transcript: record.transcript, record, retry: false };
    } catch (error) {
      if (!budgetCharged) this.limiter.allowInvalidAttempt(channelRef);
      if (error instanceof PairingClaimReplayError) throw error;
      throw new PairingClaimRefusedError("pairing claim refused");
    }
  }
}

function refuse(): never { throw new PairingClaimRefusedError("pairing claim refused"); }

function validateClaim(claim: SubmitPairingClaimRequest, context: HostPairingClaimContext): void {
  if (claim.claimToken.length < 16 ||
    !validUid(claim.pairingCeremonyUid, "prc") || claim.pairingCeremonyUid !== context.qrPayload.pairingCeremonyUid ||
    claim.hostUid !== context.qrPayload.hostUid || !validUid(claim.hostUid, "host") ||
    !bytesEqual(claim.hostSigningKeyFingerprintSha256, fingerprint(context.qrPayload)) ||
    !verifyPairingClaimSignatures(claim)) throw new PairingClaimRefusedError("pairing claim refused");
  if (!validUid(context.clientUid, "clt") || !validUid(context.principalUid, "pri") || !validUid(context.participantUid, "prt") ||
    context.userPresenceChallengeSha256.length !== 32 || context.approvalMethodRef.length === 0) throw new PairingClaimRefusedError("pairing claim refused");
  requireDate(context.createdAt, "pairing creation time");
  if (context.qrPayload.formatVersion !== 1 || context.qrPayload.claimToken.length !== 0) refuse();
  if (context.qrPayload.expiresAt === undefined || context.qrPayload.hostSigningKey === undefined || context.qrPayload.hostNoiseStaticKey === undefined ||
    context.claimTokenDigest.length !== 32 || !constantTimeEqual(context.claimTokenDigest, sha256(claim.claimToken)) ||
    context.qrPayload.hostEphemeralKey.length !== 32 || context.qrPayload.nonce.length !== 32 ||
    context.qrPayload.hostNoiseStaticKey.suiteRef !== NOISE_PAIRING_SUITE || context.qrPayload.hostNoiseStaticKey.publicKey.length !== 32 ||
    context.qrPayload.hostNoiseStaticKey.fingerprintSha256.length !== 32) throw new PairingClaimRefusedError("pairing claim refused");
  try { validatePairingEncryptionKeys([context.qrPayload.hostNoiseStaticKey]); validatePairingEncryptionKeys(claim.encryptionKeys); } catch { throw new PairingClaimRefusedError("pairing claim refused"); }
  if (claim.displayName.trim().length === 0 || Buffer.byteLength(claim.displayName, "utf8") > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(claim.displayName) ||
    !["ios", "ipados", "macos", "cli"].includes(claim.platformRef) || claim.phoneEphemeralKey.length !== 32) throw new PairingClaimRefusedError("pairing claim refused");
  const canonical = canonicalProtoBytes(SubmitPairingClaimRequestSchema, claim);
  if (canonical.length > MAX_CLAIM_BYTES) throw new PairingClaimRefusedError("pairing claim refused");
  const publicKeys = [...claim.signingKeys.map((entry) => entry.key!.publicKey), ...claim.encryptionKeys.map((entry) => entry.publicKey)];
  if (new Set(publicKeys.map((key) => Buffer.from(key).toString("hex"))).size !== publicKeys.length) refuse();
}

function createTranscript(claim: SubmitPairingClaimRequest, context: HostPairingClaimContext): PairingTranscript {
  const qr = context.qrPayload;
  return create(PairingTranscriptSchema, {
    formatVersion: 1, protocolRevision: 1, pairingCeremonyUid: claim.pairingCeremonyUid,
    hostUid: qr.hostUid, clientUid: context.clientUid, principalUid: context.principalUid, participantUid: context.participantUid,
    hostSigningKey: qr.hostSigningKey, clientSigningKeys: claim.signingKeys, clientEncryptionKeys: claim.encryptionKeys,
    hostEphemeralKey: qr.hostEphemeralKey, clientEphemeralKey: claim.phoneEphemeralKey, hostNonce: qr.nonce, clientNonce: claim.phoneNonce,
    ...(qr.relayRef === undefined ? {} : { relayRef: qr.relayRef }), clientDisplayName: claim.displayName, clientPlatformRef: claim.platformRef,
    createdAt: timestamp(context.createdAt), expiresAt: qr.expiresAt,
    encryptionSuiteRef: NOISE_PAIRING_SUITE, approvalMethodRef: context.approvalMethodRef,
    userPresenceChallengeSha256: context.userPresenceChallengeSha256, hostNoiseStaticKey: qr.hostNoiseStaticKey,
  });
}

function fingerprint(qr: PairingQrPayload): Uint8Array { return qr.hostSigningKey === undefined ? new Uint8Array() : publicSigningKeyFingerprint(qr.hostSigningKey); }
function sha256(value: Uint8Array): Uint8Array { return new Uint8Array(createHash("sha256").update(value).digest()); }
function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean { return left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right)); }
function timestamp(date: Date) { return create(TimestampSchema, { seconds: BigInt(Math.floor(date.getTime() / 1000)), nanos: (date.getTime() % 1000) * 1_000_000 }); }

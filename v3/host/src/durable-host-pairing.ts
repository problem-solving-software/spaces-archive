import { SubmitPairingClaimRequestSchema, SubmitPairingClaimResponseSchema, type SubmitPairingClaimRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { DurableHostPairingClaimAdmission, PairingClaimRefusedError, PairingClaimReplayError } from "./durable-host-pairing-claims.ts";
import { PairingClaimRateLimiter } from "./pairing-claim-rate-limit.ts";
import type { HostPairingBegins } from "./host-pairing-begins.ts";
import { clone, create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { ApprovePairingRequestSchema, type ApprovePairingRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PAIRING_NATIVE_APPROVAL_METHOD, verifyPairingLocalAttestation } from "../../shared/ts/pairing-local-attestation.ts";
import type { FinalizePairingRequest, FinalizePairingResponse } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { FinalizePairingRequestSchema, FinalizePairingResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import type { Client, PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { ClientKeyPurpose, ClientKind, ClientSchema, PairingCeremonySchema, PairingState } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { NOISE_PAIRING_SUITE, validatePairingEncryptionKeys } from "../../shared/ts/pairing-encryption-keys.ts";
import { pairingHostCountersigningPayload, pairingTranscriptSigningMaterial } from "../../shared/ts/pairing-signatures.ts";
import { publicSigningKeyFingerprint, verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { DurableHostSecurityHostedAgentStore } from "./durable-host-security-hosted-agent.ts";
import { DurablePairingRecords } from "./durable-pairing-records.ts";
import { HostSecurityInvariantError, bytesEqual, messageBytes, requireDate, timestamp, validateSigningKey } from "./durable-host-security-utils.ts";
import { validUid } from "./host-router.ts";
import { prepareHostNoise, loadPinnedHostNoise } from "./durable-host-noise-provisioning.ts";
import { recoverPairingFinalization, storePairingFinalizationReceipt } from "./durable-pairing-finalization-receipts.ts";

const MAX_REQUEST_BYTES = 1024;

export class DurableHostPairingStore extends DurableHostSecurityHostedAgentStore {
  _prepareHostNoiseFromNative(bridge: Parameters<typeof prepareHostNoise>[2]): void {
    this.requirePairingReady();
    prepareHostNoise(this._database, this.identity().hostUid, bridge);
  }

  _loadPinnedHostNoiseFromNative(bridge: Parameters<typeof loadPinnedHostNoise>[2], hostUid: string) {
    this.requirePairingReady();
    if (this.identity().hostUid !== hostUid) fail("Host Noise identity changed");
    return loadPinnedHostNoise(this._database, hostUid, bridge);
  }
  #pairingCancellationInProgress = false;
  readonly #pairingClaimLimiter = new PairingClaimRateLimiter();

  /** Internal controller composition; neither this method nor Begin custody is an RPC authority.
   * The transport owns channelRef. Resolve live custody inside the same transaction as admission,
   * including retries, then recheck before commit in case a native/clock callback cancelled it.
   */
  protected _admitPairingClaimFromBegin(request: SubmitPairingClaimRequest, begins: HostPairingBegins, channelRef: string) {
    try {
      this.requirePairingReady();
      const input = clone(SubmitPairingClaimRequestSchema, request);
      const admission = new DurableHostPairingClaimAdmission(this._pairingRecords(), this.#pairingClaimLimiter, this._clock);
      return this._database.transaction(() => {
        const result = admission.admit(input, () => begins.claimContext(input.pairingCeremonyUid), channelRef);
        begins.claimContext(result.record.pairingCeremonyUid);
        return result;
      }).immediate();
    } catch (error) {
      if (error instanceof PairingClaimReplayError) throw error;
      throw new PairingClaimRefusedError("pairing claim refused");
    }
  }

  /** Dedicated pre-auth controller response. Raw claim/token hashes never leave admission. */
  _submitPairingClaimFromBegin(request: SubmitPairingClaimRequest, begins: HostPairingBegins, channelRef: string) {
    const { transcript: t, record } = this._admitPairingClaimFromBegin(request, begins, channelRef);
    const approved = record.state === "approved";
    if ((!approved && record.state !== "awaiting-approval") ||
        (approved && record.hostApprovalSignature?.length !== 64)) throw new PairingClaimRefusedError("pairing claim refused");
    const ceremony = create(PairingCeremonySchema, {
      pairingCeremonyUid: record.pairingCeremonyUid, hostUid: t.hostUid,
      state: approved ? PairingState.APPROVED : PairingState.AWAITING_HOST_APPROVAL,
      createdAt: timestamp(record.createdAt), expiresAt: timestamp(record.expiresAt),
      claimedClientName: t.clientDisplayName, claimedPlatformRef: t.clientPlatformRef,
      transcriptSha256: record.transcriptDigest, tentativeClientUid: t.clientUid,
      principalUid: t.principalUid, participantUid: t.participantUid,
      claimedSigningKeys: t.clientSigningKeys, claimedEncryptionKeys: t.clientEncryptionKeys,
    });
    const response = create(SubmitPairingClaimResponseSchema, { ceremony, transcript: t });
    if (approved) response.hostApprovalSignature = record.hostApprovalSignature!.slice();
    return response;
  }

  /** Authenticated native-controller operation only. Erase volatile authority first; if the
   * durable cancellation cannot commit, close this security store so approval cannot survive it.
   * Restart recovery cancels pending records before the replacement store becomes available.
   */
  protected _cancelPairingFromNative(uid: string, begins: HostPairingBegins): void {
    this.requirePairingReady();
    if (!validUid(uid, "prc")) fail("pairing cancellation refused");
    this.#pairingCancellationInProgress = true;
    try {
      begins.cancel(uid);
      this.#terminatePairingUIDs([uid]);
    } catch {
      try { this.close(); } catch { /* close marks the store closed before releasing SQLite. */ }
      fail("pairing cancellation refused");
    } finally { this.#pairingCancellationInProgress = false; }
  }

  /** Authenticated native connection teardown. Volatile Begin authority is erased first;
   * affected durable ceremonies are then cancelled in one transaction. */
  public _disconnectPairingFromNative(native: Parameters<HostPairingBegins["disconnectAuthority"]>[0], begins: HostPairingBegins): void {
    const previousCancellation = this.#pairingCancellationInProgress;
    this.#pairingCancellationInProgress = true;
    try {
      const uids = begins.disconnectAuthority(native);
      this.#terminatePairingUIDs(uids);
    } catch {
      try { this.close(); } catch { /* close marks the store unavailable. */ }
      fail("pairing disconnect refused");
    } finally { this.#pairingCancellationInProgress = previousCancellation; }
  }

  #terminatePairingUIDs(uids: readonly string[]): void {
    this._requireOpen();
    if (this._database.inTransaction) fail("pairing cancellation requires its own transaction");
    this._database.transaction(() => {
      const records = this._pairingRecords();
      for (const uid of uids) {
        const record = records.read(uid);
        if (record?.state === "awaiting-approval" || record?.state === "approved") records.terminate(uid, "cancelled");
      }
    }).immediate();
  }

  private requirePairingReady(): void {
    this._requireOpen();
    if (this.#pairingCancellationInProgress) fail("pairing cancellation in progress");
  }

  protected _pairingRecords(): DurablePairingRecords {
    return new DurablePairingRecords(this._database, this._clock);
  }

  /** Internal native-controller seam, deliberately not a public RPC. The caller must resolve
   * this context from authenticated Host-local Begin custody and consume the native challenge
   * before calling. A failed commit never restores that challenge: cancel/start a new ceremony.
   * A request-supplied key/peer or a presence Boolean cannot establish this precondition.
   */
  public _approvePairingFromNative(request: ApprovePairingRequest, context: {
    readonly ceremonyUid: string;
    readonly uiPeerDigest: Uint8Array;
    readonly pinnedApprovalKey: PublicSigningKey;
  }): void {
    try {
      this.requirePairingReady();
      const input = clone(ApprovePairingRequestSchema, request);
      const peer = new Uint8Array(context.uiPeerDigest);
      const key = clone(PublicSigningKeySchema, context.pinnedApprovalKey);
      const uid = context.ceremonyUid;
      if (canonicalProtoBytes(ApprovePairingRequestSchema, input).length > 4096 ||
          !validUid(uid, "prc") || input.pairingCeremonyUid !== uid ||
          input.displayedTranscriptSha256.length !== 32 || input.userPresence === undefined) fail("pairing approval refused");
      const proof = input.userPresence;
      const transaction = this._database.transaction(() => {
        const record = this._pairingRecords().read(uid);
        if (record?.state !== "awaiting-approval" || record.transcript === undefined) fail("pairing approval refused");
        const transcript = record.transcript;
        validateTranscript(transcript, { pairingCeremonyUid: uid, clientUid: transcript.clientUid }, this.identity());
        const material = pairingTranscriptSigningMaterial(transcript);
        if (!bytesEqual(material.transcriptDigest, input.displayedTranscriptSha256) ||
            !bytesEqual(record.transcriptDigest, material.transcriptDigest) ||
            transcript.approvalMethodRef !== PAIRING_NATIVE_APPROVAL_METHOD ||
            !bytesEqual(transcript.userPresenceChallengeSha256, createHash("sha256").update(proof.challengeNonce).digest())) fail("pairing approval refused");
        const started = this._clock();
        requireDate(started, "security clock");
        if (proof.issuedAt === undefined || proof.expiresAt === undefined) fail("pairing approval refused");
        const issuedNanos = proof.issuedAt.seconds * 1_000_000_000n + BigInt(proof.issuedAt.nanos);
        const expiresNanos = proof.expiresAt.seconds * 1_000_000_000n + BigInt(proof.expiresAt.nanos);
        if (issuedNanos < BigInt(record.createdAt.getTime()) * 1_000_000n ||
            expiresNanos > BigInt(record.expiresAt.getTime()) * 1_000_000n) fail("pairing approval refused");
        const verify = (now: Date) => verifyPairingLocalAttestation({ ceremonyUid: uid, uiPeerDigest: peer,
          displayedTranscriptDigest: material.transcriptDigest, pinnedApprovalKey: key, now: timestamp(now), proof });
        if (started < record.createdAt || started >= record.expiresAt || !verify(started)) fail("pairing approval refused");
        const signature = this.signWithHostIdentity(material.hostApprovalSigningPayload);
        if (!verifySessionAuthSignature(this.identity().activeSigningKey, material.hostApprovalSigningPayload, signature)) fail("pairing approval signing failed");
        const finished = this._clock();
        requireDate(finished, "security clock");
        if (finished < started || !verify(finished)) fail("pairing approval refused");
        // The record transition samples the clock once more. Carry the last checked time and
        // proof deadline into it so rollback or expiry during that final read cannot commit.
        this._pairingRecords().approve(uid, signature, { notBeforeMs: finished.getTime(),
          expiresAtMs: Number(proof.expiresAt.seconds) * 1000 + proof.expiresAt.nanos / 1_000_000 });
      });
      transaction.immediate();
    } catch { throw new HostSecurityInvariantError("pairing approval refused"); }
  }

  /**
   * Finalizes only a controller-approved record. Claim proof and local-presence verification are
   * preconditions owned by the pairing controller; this seam deliberately has no approval bypass.
   */
  finalizeApprovedPairing(request: FinalizePairingRequest): FinalizePairingResponse {
    try {
      return this.finalizeInsideBoundary(clone(FinalizePairingRequestSchema, request));
    } catch {
      throw new HostSecurityInvariantError("pairing finalization refused");
    }
  }

  private finalizeInsideBoundary(request: FinalizePairingRequest): FinalizePairingResponse {
    this.requirePairingReady();
    try {
      if (canonicalProtoBytes(FinalizePairingRequestSchema, request).length > MAX_REQUEST_BYTES) fail("pairing finalize request refused");
    } catch { fail("pairing finalize request refused"); }
    if (!validUid(request.pairingCeremonyUid, "prc") || !validUid(request.clientUid, "clt")) fail("pairing finalize request refused");
    if (request.transcriptSha256.length !== 32 || request.clientTranscriptSignature.length !== 64) fail("pairing finalize request refused");
    const now = this._clock();
    requireDate(now, "security clock");
    let result: FinalizePairingResponse | undefined;
    const transaction = this._database.transaction(() => {
      const record = this._pairingRecords().read(request.pairingCeremonyUid);
      if (record === undefined) fail("pairing ceremony refused");
      if (record.state === "consumed") {
        result = recoverPairingFinalization(this._database, record, request,
          this._requiredClient(request.clientUid), this.identity().activeSigningKey);
        return;
      }
      if (record.state !== "approved" || record.transcript === undefined || record.hostApprovalSignature === undefined) fail("pairing ceremony refused");
      if (now < record.createdAt || now >= record.expiresAt) fail("pairing ceremony refused");
      const transcript = record.transcript;
      validateTranscript(transcript, request, this.identity());
      const material = pairingTranscriptSigningMaterial(transcript);
      if (!bytesEqual(material.transcriptDigest, request.transcriptSha256)) fail("pairing ceremony refused");
      const auth = transcript.clientSigningKeys.find((key) => key.purpose === ClientKeyPurpose.AUTHENTICATION)?.key;
      if (auth === undefined || !verifySessionAuthSignature(auth, material.clientSigningPayload, request.clientTranscriptSignature)) fail("pairing ceremony refused");
      const hostIdentity = this.identity();
      if (!verifySessionAuthSignature(hostIdentity.activeSigningKey, material.hostApprovalSigningPayload, record.hostApprovalSignature)) fail("pairing ceremony refused");
      const client = clientFromTranscript(transcript, now);
      this._validateClient(client);
      const countersigningPayload = pairingHostCountersigningPayload(material.transcriptDigest, request.clientTranscriptSignature);
      const hostSignature = this.signWithHostIdentity(countersigningPayload);
      if (!verifySessionAuthSignature(hostIdentity.activeSigningKey, countersigningPayload, hostSignature)) fail("pairing finalization signing failed");
      this._registerClientInsideTransaction(client, now);
      this._pairingRecords().consume(request.pairingCeremonyUid, request.clientTranscriptSignature, hostSignature);
      result = createResponse(client, hostSignature);
      storePairingFinalizationReceipt(this._database, request, result);
    });
    transaction.immediate();
    return result!;
  }
}

function fail(message: string): never { throw new HostSecurityInvariantError(message); }

function validateTranscript(transcript: PairingTranscript, request: Pick<FinalizePairingRequest, "pairingCeremonyUid" | "clientUid">, identity: ReturnType<DurableHostPairingStore["identity"]>): void {
  if (transcript.formatVersion !== 1 || transcript.protocolRevision !== 1 || transcript.pairingCeremonyUid !== request.pairingCeremonyUid || transcript.clientUid !== request.clientUid || transcript.hostUid !== identity.hostUid || transcript.principalUid !== identity.localOwnerPrincipal.principalUid || transcript.participantUid !== identity.localOwnerParticipant.participantUid || transcript.hostSigningKey === undefined || !bytesEqual(publicSigningKeyFingerprint(transcript.hostSigningKey), identity.activeSigningKeyFingerprint) || !bytesEqual(messageBytes(PublicSigningKeySchema, transcript.hostSigningKey), messageBytes(PublicSigningKeySchema, identity.activeSigningKey))) fail("pairing ceremony refused");
  if (transcript.hostEphemeralKey.length !== 32 || transcript.clientEphemeralKey.length !== 32 || transcript.hostNonce.length !== 32 || transcript.clientNonce.length !== 32 || transcript.userPresenceChallengeSha256.length !== 32 || transcript.clientDisplayName.trim().length === 0 || Buffer.byteLength(transcript.clientDisplayName, "utf8") > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(transcript.clientDisplayName) || transcript.encryptionSuiteRef !== NOISE_PAIRING_SUITE || transcript.approvalMethodRef.length === 0) fail("pairing ceremony refused");
  if (transcript.createdAt === undefined || transcript.expiresAt === undefined || transcript.clientSigningKeys.length < 1) fail("pairing ceremony refused");
  validateSigningKeys(transcript.clientSigningKeys);
  validatePairingEncryptionKeys(transcript.clientEncryptionKeys);
  const clientKeys = [...transcript.clientSigningKeys, ...transcript.clientEncryptionKeys];
  if (new Set(clientKeys.map((key) => Buffer.from(key.fingerprintSha256).toString("hex"))).size !== clientKeys.length) fail("pairing ceremony refused");
  const publicKeys = [
    ...transcript.clientSigningKeys.map((key) => key.key!.publicKey),
    ...transcript.clientEncryptionKeys.map((key) => key.publicKey),
  ];
  if (new Set(publicKeys.map((key) => Buffer.from(key).toString("hex"))).size !== publicKeys.length) fail("pairing ceremony refused");
  if (transcript.hostNoiseStaticKey?.purpose !== ClientKeyPurpose.NOISE_STATIC) fail("pairing ceremony refused");
  validatePairingEncryptionKeys([transcript.hostNoiseStaticKey]);
}

function validateSigningKeys(keys: PairingTranscript["clientSigningKeys"]): void {
  const purposes = new Set<number>();
  const fingerprints = new Set<string>();
  for (const entry of keys) {
    if (entry.key === undefined || ![ClientKeyPurpose.AUTHENTICATION, ClientKeyPurpose.APPROVAL].includes(entry.purpose) || purposes.has(entry.purpose)) fail("pairing ceremony refused");
    validateSigningKey(entry.key);
    if (!bytesEqual(publicSigningKeyFingerprint(entry.key), entry.fingerprintSha256)) fail("pairing ceremony refused");
    const fingerprint = Buffer.from(entry.fingerprintSha256).toString("hex");
    if (fingerprints.has(fingerprint)) fail("pairing ceremony refused");
    purposes.add(entry.purpose); fingerprints.add(fingerprint);
  }
  if (!purposes.has(ClientKeyPurpose.AUTHENTICATION)) fail("pairing ceremony refused");
}

function clientFromTranscript(transcript: PairingTranscript, now: Date): Client {
  const kind = new Map<string, ClientKind>([
    ["ios", ClientKind.IPHONE], ["ipados", ClientKind.IPAD], ["macos", ClientKind.MAC], ["cli", ClientKind.CLI],
  ]).get(transcript.clientPlatformRef);
  if (kind === undefined) fail("pairing ceremony refused");
  return create(ClientSchema, {
    clientUid: transcript.clientUid, hostUid: transcript.hostUid, displayName: transcript.clientDisplayName,
    platformRef: transcript.clientPlatformRef, signingKeys: transcript.clientSigningKeys, encryptionKeys: transcript.clientEncryptionKeys,
    pairingTranscriptSha256: pairingTranscriptSigningMaterial(transcript).transcriptDigest, pairedAt: timestamp(now),
    principalUid: transcript.principalUid, participantUid: transcript.participantUid, kind,
  });
}

function createResponse(client: Client, hostSignature: Uint8Array): FinalizePairingResponse {
  return create(FinalizePairingResponseSchema, { client, hostTranscriptSignature: hostSignature });
}

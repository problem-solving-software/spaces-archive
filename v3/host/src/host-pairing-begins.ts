import { clone, create } from "@bufbuild/protobuf";
import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { BeginPairingRequestSchema, type BeginPairingRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PairingQrPayloadSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { PAIRING_NATIVE_APPROVAL_METHOD } from "../../shared/ts/pairing-local-attestation.ts";
import type { HostSecurityIdentity } from "./durable-host-security-types.ts";
import type { HostPairingClaimContext } from "./durable-host-pairing-claims.ts";
import { timestamp } from "./durable-host-security-utils.ts";
import { nativeHostNoiseDeclaration } from "./native-host-noise.ts";

/** Supplied by the authenticated, user-present native Begin controller, never by RPC input.
 * The issuer binds its challenge to the verified Mac peer and this ceremony; only its hash is
 * returned here. Later claim acceptance must bind that same challenge to the immutable transcript.
 */
export interface NativePairingBeginAuthority {
  issueChallenge(ceremonyUid: string, expiresAt: Date): Uint8Array | Promise<Uint8Array>;
  cancelChallenge(ceremonyUid: string): void;
}
type Entry = { expiresAt: Date; native: NativePairingBeginAuthority; context?: HostPairingClaimContext; ephemeral?: KeyObject };

/** Ephemeral Host-owned Begin custody. No public route, private-key export or device trust.
 * The signed native presence/pin delivery remains a caller precondition until IPC is composed.
 */
export class HostPairingBegins {
  readonly #entries = new Map<string, Entry>();
  readonly #revokedAuthorities = new WeakSet<object>();
  #lastTime = -Infinity;
  #closed = false;
  constructor(private readonly identity: () => HostSecurityIdentity,
    bridge: Parameters<typeof nativeHostNoiseDeclaration>[0],
    private readonly clock: () => Date = () => new Date(),
    private readonly loadNoise: (hostUid: string) => ReturnType<typeof nativeHostNoiseDeclaration> =
      hostUid => nativeHostNoiseDeclaration(bridge, hostUid, "load")) {}

  async beginFromNative(request: BeginPairingRequest, native: NativePairingBeginAuthority) {
    if (this.#revokedAuthorities.has(native)) refuse();
    const input = clone(BeginPairingRequestSchema, request);
    if (canonicalProtoBytes(BeginPairingRequestSchema, input).length > 128) refuse();
    const ttl = input.ttlMs ?? 600_000n;
    if (typeof ttl !== "bigint" || ttl <= 0n || ttl > 600_000n) refuse();
    const now = this.now();
    for (const [uid, entry] of this.#entries) if (now >= entry.expiresAt) this.cancel(uid);
    if (this.#revokedAuthorities.has(native) || this.#entries.size >= 128) refuse();
    const expiresAt = new Date(now.getTime() + Number(ttl));
    if (expiresAt.getTime() > 253_402_300_799_999) refuse();
    const uid = mint("prc");
    const entry: Entry = { expiresAt, native };
    this.#entries.set(uid, entry); // Reserve capacity before any native operation.
    try {
      const identity = this.identity();
      const hostUid = identity.hostUid;
      const principalUid = identity.localOwnerPrincipal.principalUid;
      const participantUid = identity.localOwnerParticipant.participantUid;
      const noise = this.loadNoise(hostUid);
      const challengeDigest = new Uint8Array(await native.issueChallenge(uid, new Date(expiresAt)));
      if (this.#revokedAuthorities.has(native) || challengeDigest.length !== 32 || this.now() >= expiresAt || this.#entries.get(uid) !== entry) refuse();
      const currentIdentity = this.identity();
      if (currentIdentity.hostUid !== hostUid ||
          currentIdentity.localOwnerPrincipal.principalUid !== principalUid ||
          currentIdentity.localOwnerParticipant.participantUid !== participantUid ||
          !bytesEqual(canonicalProtoBytes(PublicSigningKeySchema, currentIdentity.activeSigningKey),
                      canonicalProtoBytes(PublicSigningKeySchema, identity.activeSigningKey))) refuse();
      const ephemeral = generateKeyPairSync("x25519");
      const jwk = ephemeral.publicKey.export({ format: "jwk" });
      const token = randomBytes(32);
      const qr = create(PairingQrPayloadSchema, { formatVersion: 1, pairingCeremonyUid: uid,
        hostUid, hostDisplayName: "Spaces Host", hostSigningKey: identity.activeSigningKey,
        hostEphemeralKey: Buffer.from(jwk.x!, "base64url"), nonce: randomBytes(32), claimToken: token,
        expiresAt: timestamp(expiresAt), hostNoiseStaticKey: noise });
      if (this.now() >= expiresAt || this.#entries.get(uid) !== entry) refuse();
      const retainedQr = clone(PairingQrPayloadSchema, qr); retainedQr.claimToken = new Uint8Array();
      entry.context = { qrPayload: retainedQr, claimTokenDigest: createHash("sha256").update(token).digest(),
        clientUid: mint("clt"), principalUid, participantUid, userPresenceChallengeSha256: challengeDigest,
        approvalMethodRef: PAIRING_NATIVE_APPROVAL_METHOD, createdAt: now };
      entry.ephemeral = ephemeral.privateKey;
      return qr;
    } catch (error) { this.cancel(uid); throw error; }
  }

  /** Revoke one authenticated native connection before running its teardown callbacks. */
  disconnectAuthority(native: NativePairingBeginAuthority): string[] {
    this.#revokedAuthorities.add(native);
    const uids: string[] = [];
    const callbacks: Array<() => void> = [];
    for (const [uid, entry] of this.#entries) {
      if (entry.native !== native) continue;
      uids.push(uid);
      this.#entries.delete(uid);
      delete entry.context;
      delete entry.ephemeral;
      callbacks.push(() => { try { native.cancelChallenge(uid); } catch {} });
    }
    for (const callback of callbacks) callback();
    return uids;
  }

  claimContext(uid: string): HostPairingClaimContext {
    const time = this.now();
    const entry = this.#entries.get(uid);
    if (entry === undefined) refuse();
    if (time >= entry.expiresAt) { this.cancel(uid); refuse(); }
    const context = entry.context;
    if (context === undefined) refuse();
    return { ...context, qrPayload: clone(PairingQrPayloadSchema, context.qrPayload),
      claimTokenDigest: new Uint8Array(context.claimTokenDigest),
      userPresenceChallengeSha256: new Uint8Array(context.userPresenceChallengeSha256),
      createdAt: new Date(context.createdAt) };
  }

  /** Also used after finalization. Drops ephemeral authority even if native teardown fails. */
  cancel(uid: string): void {
    const entry = this.#entries.get(uid);
    if (entry === undefined) return;
    this.#entries.delete(uid);
    delete entry.context; delete entry.ephemeral;
    try { entry.native.cancelChallenge(uid); } catch { /* No restoration of Host authority. */ }
  }

  close(): void {
    this.#closed = true;
    for (const uid of this.#entries.keys()) this.cancel(uid);
  }

  private now(): Date {
    const time = new Date(this.clock());
    const ms = time.getTime();
    if (this.#closed || !Number.isFinite(ms) || ms < -62_135_596_800_000 ||
        ms > 253_402_300_799_999 || ms < this.#lastTime) refuse();
    this.#lastTime = ms;
    return time;
  }
}

function mint(prefix: "prc" | "clt"): string { return `${prefix}_${Bun.randomUUIDv7().replaceAll("-", "").toLowerCase()}`; }
function refuse(): never { throw new Error("pairing Begin refused"); }
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

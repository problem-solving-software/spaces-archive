import { PairingHTTPHandler } from "./pairing-http-handler.ts";
import type { SubmitPairingClaimRequest, SubmitPairingClaimResponse, FinalizePairingRequest, FinalizePairingResponse } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { create, toJsonString } from "@bufbuild/protobuf";
import { BeginPairingRequestSchema, type ApprovePairingRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { PairingQrPayloadSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm, type PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { HostPairingBegins, type NativePairingBeginAuthority } from "./host-pairing-begins.ts";
import { NativeHostBridgeOperation as Op } from "./native-host-bridge-operation.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import type { HostSecurityIdentity } from "./durable-host-security-types.ts";
import { decodePairingNextEvent, decodePairingChallengeDigest, encodePairingIssueRequest,
  encodePairingQrDelivery, encodePairingConnectionHandle, encodePairingTranscriptBinding,
  encodePairingApprovalCompletion, decodePairingChallengeDigest as decodeTranscriptDigest, type PairingNextEvent } from "./native-pairing-protocol.ts";
import { pairingTranscriptSigningMaterial } from "../../shared/ts/pairing-signatures.ts";

type BeginEvent = Extract<PairingNextEvent, { tag: "begin" }>;
type Bridge = {
  request(operation: Op, body: Uint8Array): Uint8Array;
  controlRequest(operation: Op, body: Uint8Array): Promise<Uint8Array>;
  observeClose(listener: (epoch: number) => void): () => void;
};
type Connection = { handle: bigint; authority: NativePairingBeginAuthority; peer: Uint8Array; key: Uint8Array;
  lastRequest: bigint; issuingRequest: bigint; revoked: boolean; approvalRequest?: bigint; lastApprovalRequest?: bigint; closing?: Promise<void> };

/** One native bridge lifetime. Public claim/approval routing remains separately disabled. */
export class NativePairingRuntime {
  readonly #begins: HostPairingBegins;
  readonly #connections = new Map<bigint, Connection>();
  readonly #ceremonies = new Map<string, { connection: bigint; request: bigint }>();
  #timer?: ReturnType<typeof setTimeout>;
  #unsubscribe: (() => void) | undefined;
  #stopped = false;
  #started = false;
  #failureReported = false;

  constructor(private readonly options: {
    bridge: Bridge;
    identity: () => HostSecurityIdentity;
    prepareNoiseKey: () => void;
    loadNoiseKey: NonNullable<ConstructorParameters<typeof HostPairingBegins>[3]>;
    submitClaim?: (request: SubmitPairingClaimRequest, begins: HostPairingBegins, channelRef: string) => SubmitPairingClaimResponse;
    finalizeClaim?: (request: FinalizePairingRequest) => FinalizePairingResponse;
    approveClaim?: (request: ApprovePairingRequest, context: { ceremonyUid: string; uiPeerDigest: Uint8Array; pinnedApprovalKey: PublicSigningKey }) => void;
    disconnect: (authority: NativePairingBeginAuthority, begins: HostPairingBegins) => void;
    failed: () => void;
    canBegin?: () => boolean;
    stopped?: () => void;
  }) { this.#begins = new HostPairingBegins(options.identity, options.bridge, undefined, options.loadNoiseKey); }

  /** Owns live Begin context; this factory does not bind or enable an HTTPS listener. */
  createHTTPHandler(origin: string): PairingHTTPHandler {
    return new PairingHTTPHandler({ origin,
      submit: async (request, channelRef) => {
        if (!this.#started || this.#stopped || !this.options.submitClaim) throw new Error("pairing unavailable");
        const response = this.options.submitClaim(request, this.#begins, channelRef);
        if (response.transcript === undefined) return response;
        const ownership = this.#ceremonies.get(response.transcript.pairingCeremonyUid);
        const connection = ownership === undefined ? undefined : this.#connections.get(ownership.connection);
        if (ownership === undefined || connection === undefined || connection.revoked) throw new Error("pairing transcript unavailable");
        try {
          const digest = decodeTranscriptDigest(await this.options.bridge.controlRequest(Op.PAIRING_BIND_TRANSCRIPT,
            encodePairingTranscriptBinding({ connection: ownership.connection, transcript: response.transcript })));
          if (this.#stopped || connection.revoked || this.#connections.get(ownership.connection) !== connection ||
              this.#ceremonies.get(response.transcript.pairingCeremonyUid) !== ownership) {
            throw new Error("pairing transcript delivery was invalidated");
          }
          if (!Buffer.from(digest).equals(Buffer.from(pairingTranscriptSigningMaterial(response.transcript).transcriptDigest))) {
            throw new NativeHostBridgeError("protocol");
          }
        } catch (error) {
          if (error instanceof NativeHostBridgeError &&
              ["closed", "malformed", "protocol", "native-addon"].includes(error.kind)) {
            this.#fail();
          } else if (!this.#stopped && !connection.revoked) {
            try { await this.#close(ownership.connection, connection); } catch { this.#fail(); }
          }
          throw error;
        }
        return response;
      },
      finalize: request => {
        if (!this.#started || this.#stopped || !this.options.finalizeClaim) throw new Error("pairing unavailable");
        // Consumed receipt recovery intentionally does not require a live Begin entry.
        return this.options.finalizeClaim(request);
      },
    });
  }

  start(): void {
    if (this.#stopped || this.#started) throw new Error("native pairing unavailable");
    this.#started = true;
    this.#unsubscribe = this.options.bridge.observeClose(() => this.#fail());
    void this.#poll();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.options.stopped?.();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#unsubscribe?.(); this.#unsubscribe = undefined;
    let failed = false;
    for (const connection of this.#connections.values()) {
      try { this.#revoke(connection); } catch { failed = true; }
    }
    this.#begins.close();
    this.#connections.clear();
    if (failed) this.#reportFailure();
  }

  async #poll(): Promise<void> {
    if (this.#stopped) return;
    try {
      const event = decodePairingNextEvent(await this.options.bridge.controlRequest(Op.PAIRING_NEXT, new Uint8Array()));
      if (this.#stopped) return;
      if (event.tag === "closed") {
        const connection = this.#connections.get(event.connection);
        if (connection) this.#revoke(connection);
        // A native peer may close before the Host ever received its Begin. No Host authority then exists.
        await this.#empty(Op.PAIRING_ACKNOWLEDGE_CLOSURE, encodePairingConnectionHandle(event.connection));
        if (connection) this.#connections.delete(event.connection);
      } else if (event.tag === "begin") {
        const connection = this.#connection(event);
        if (!connection.revoked && event.request > connection.lastRequest) {
          connection.lastRequest = event.request;
          connection.issuingRequest = event.request;
          // beginFromNative invokes issueChallenge synchronously before its first await; it captures this request.
          void this.#begin(event, connection);
        } else if (!connection.revoked && event.request < connection.lastRequest) {
          throw new NativeHostBridgeError("protocol");
        }
      } else if (event.tag === "approval") {
        const connection = this.#connections.get(event.connection);
        const ownership = this.#ceremonies.get(event.approval.pairingCeremonyUid);
        if (!connection || connection.revoked || !ownership || ownership.connection !== event.connection) {
          if (connection && !connection.revoked) await this.#refuseApproval(connection, event.request);
        } else if (connection.approvalRequest === event.request || connection.lastApprovalRequest === event.request) {
          // Polling can repeat an unacknowledged event. Never run durable approval twice.
        } else if (connection.approvalRequest !== undefined) {
          throw new NativeHostBridgeError("protocol");
        } else {
          connection.approvalRequest = event.request;
          void this.#approve(event.approval, event.request, connection, ownership);
        }
      }
      if (!this.#stopped) {
        this.#timer = setTimeout(() => { void this.#poll(); }, 100);
        this.#timer.unref();
      }
    } catch { if (!this.#stopped) this.#fail(); }
  }

  async #approve(request: ApprovePairingRequest, nativeRequest: bigint, connection: Connection,
    ownership: { connection: bigint; request: bigint }): Promise<void> {
    let approved = false;
    try {
      if (!this.options.approveClaim) throw new Error("pairing approval unavailable");
      const key = create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.P256_SHA256, publicKey: connection.key.slice() });
      this.options.approveClaim(request, { ceremonyUid: request.pairingCeremonyUid, uiPeerDigest: connection.peer.slice(), pinnedApprovalKey: key });
      if (this.#stopped || connection.revoked || connection.approvalRequest !== nativeRequest ||
          this.#connections.get(connection.handle) !== connection || this.#ceremonies.get(request.pairingCeremonyUid) !== ownership) return;
      await this.#empty(Op.PAIRING_COMPLETE_APPROVAL, encodePairingApprovalCompletion({ connection: connection.handle, request: nativeRequest, approved: true }));
      approved = true;
    } catch (error) {
      if (error instanceof NativeHostBridgeError && ["closed", "malformed", "protocol", "native-addon"].includes(error.kind)) { this.#fail(); return; }
      if (!this.#stopped && !connection.revoked) {
        try { await this.#refuseApproval(connection, nativeRequest); } catch { this.#fail(); }
      }
    } finally {
      if (connection.approvalRequest === nativeRequest) delete connection.approvalRequest;
      if (approved) connection.lastApprovalRequest = nativeRequest;
    }
  }

  async #refuseApproval(connection: Connection, request: bigint): Promise<void> {
    if (this.#stopped || connection.revoked) return;
    await this.#empty(Op.PAIRING_COMPLETE_APPROVAL, encodePairingApprovalCompletion({ connection: connection.handle, request, approved: false }));
    connection.lastApprovalRequest = request;
    await this.#close(connection.handle, connection);
  }

  #connection(event: BeginEvent): Connection {
    let connection = this.#connections.get(event.connection);
    if (connection) {
      if (!Buffer.from(connection.peer).equals(event.peerDigest) || !Buffer.from(connection.key).equals(event.approvalPublicKey)) {
        throw new NativeHostBridgeError("protocol");
      }
      return connection;
    }
    if (this.#connections.size >= 16) throw new NativeHostBridgeError("protocol");
    connection = { handle: event.connection, peer: event.peerDigest.slice(), key: event.approvalPublicKey.slice(), lastRequest: 0n,
      issuingRequest: 0n, revoked: false, authority: {
        issueChallenge: async (ceremonyUid, expiresAt) => {
          const request = connection!.issuingRequest;
          return decodePairingChallengeDigest(await this.options.bridge.controlRequest(Op.PAIRING_ISSUE,
            encodePairingIssueRequest({ connection: event.connection, request, ceremonyUid, expiresAtMs: BigInt(expiresAt.getTime()) })));
        },
        cancelChallenge: () => {
          if (this.#stopped || connection!.revoked) return;
          try { void this.#close(event.connection, connection!).catch(() => this.#fail()); }
          catch { this.#fail(); }
        },
      } };
    this.#connections.set(event.connection, connection);
    return connection;
  }

  async #begin(event: BeginEvent, connection: Connection): Promise<void> {
    try {
      if (this.options.canBegin && !this.options.canBegin()) throw new Error("pairing listener unavailable");
      this.options.prepareNoiseKey();
      const qr = await this.#begins.beginFromNative(create(BeginPairingRequestSchema, { ttlMs: BigInt(event.ttlMs) }), connection.authority);
      if (this.#stopped || connection.revoked) return;
      if (this.#ceremonies.size >= 128) throw new NativeHostBridgeError("protocol");
      const ownership = { connection: event.connection, request: event.request };
      this.#ceremonies.set(qr.pairingCeremonyUid, ownership);
      await this.#empty(Op.PAIRING_DELIVER_QR, encodePairingQrDelivery({ connection: event.connection, request: event.request,
        payload: new TextEncoder().encode(toJsonString(PairingQrPayloadSchema, qr)) }));
      if (this.#stopped || connection.revoked) {
        this.#ceremonies.delete(qr.pairingCeremonyUid);
        return;
      }
    } catch (error) {
      if (this.#stopped) return;
      if (error instanceof NativeHostBridgeError && ["closed", "malformed", "protocol", "native-addon"].includes(error.kind)) {
        this.#fail(); return;
      }
      if (connection.revoked) return;
      try { await this.#close(event.connection, connection); } catch { this.#fail(); }
    }
  }

  #revoke(connection: Connection): void {
    if (connection.revoked) return;
    connection.revoked = true;
    for (const [ceremony, ownership] of this.#ceremonies) {
      if (ownership.connection === connection.handle) this.#ceremonies.delete(ceremony);
    }
    this.options.disconnect(connection.authority, this.#begins);
  }

  #close(handle: bigint, connection: Connection): Promise<void> {
    if (connection.closing) return connection.closing;
    this.#revoke(connection);
    connection.closing = this.#empty(Op.PAIRING_CLOSE, encodePairingConnectionHandle(handle));
    return connection.closing;
  }

  async #empty(operation: Op, body: Uint8Array): Promise<void> {
    const result = await this.options.bridge.controlRequest(operation, body);
    if (result.byteLength !== 0) throw new NativeHostBridgeError("protocol");
  }

  #fail(): void {
    if (this.#stopped) return;
    this.stop();
    this.#reportFailure();
  }

  #reportFailure(): void {
    if (this.#failureReported) return;
    this.#failureReported = true;
    this.options.failed();
  }
}

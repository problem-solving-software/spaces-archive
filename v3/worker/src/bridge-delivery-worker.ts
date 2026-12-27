import { create, equals, fromBinary } from "@bufbuild/protobuf";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { spawn } from "node:child_process";

import type {
  BridgeLeaseExecutor,
} from "../../host/src/bridge-service.ts";
import {
  BridgeDeliveryResultSchema,
  ReportBridgeDeliveryResultRequestSchema,
  type BridgeDeliveryInvocation,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { bridgeDeliveryOperationInputSha256 } from "../../shared/ts/bridge-delivery-contract.ts";
import type { WorkerLeaseChannel } from "./production-runtime.ts";

const LEASE_SIGNATURE_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");
const SHA256_BYTES = 32;

export interface BridgeWorkerPolicy {
  readonly maximumResponseDiagnosticBytes: number;
  readonly commandTerminationGraceMs: number;
  readonly workerRef: string;
  readonly hostSigningKey: PublicSigningKey;
  readonly leaseChannel: WorkerLeaseChannel;
  readonly now?: () => Date;
  allowAddress(url: URL, address: string): boolean;
  resolveSigningSecret?(secretRef: string, signal: AbortSignal): Promise<Uint8Array>;
}

/**
 * Worker effects implementation for spec-08 Bridge leases.
 *
 * The Host supplies only a digest-bound invocation. All DNS, TLS, network, subprocess, stdin,
 * timeout, and process-group cleanup effects remain here in the effects plane.
 */
interface BridgeEffectResult {
  readonly acknowledged: boolean;
  readonly httpStatus?: number;
  readonly commandExitCode?: number;
  readonly error?: string;
}

export class ProductionBridgeDeliveryWorker implements BridgeLeaseExecutor {
  readonly #policy: BridgeWorkerPolicy;
  readonly #consumedLeaseUids = new Set<string>();

  constructor(policy: BridgeWorkerPolicy) {
    if (
      !Number.isSafeInteger(policy.maximumResponseDiagnosticBytes) ||
      policy.maximumResponseDiagnosticBytes < 0 ||
      !Number.isSafeInteger(policy.commandTerminationGraceMs) ||
      policy.commandTerminationGraceMs < 1 ||
      typeof policy.workerRef !== "string" ||
      policy.workerRef.length === 0
    ) throw new TypeError("Bridge Worker policy limits are invalid");
    this.#policy = policy;
  }

  async executeLease(
    executionLeaseFrame: Uint8Array,
    signal: AbortSignal,
  ): Promise<void> {
    const { lease, invocation } = await this.#consumeAndValidate(
      executionLeaseFrame,
      signal,
    );
    const effectResult = lease.purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK
      ? await this.#deliverWebhook(
        invocation,
        signal,
        timestampMillis(lease.expiresAt!),
      )
      : await this.#deliverCommand(
        invocation,
        signal,
        timestampMillis(lease.expiresAt!),
      );
    const result = create(BridgeDeliveryResultSchema, {
      acknowledged: effectResult.acknowledged,
      httpStatus: effectResult.httpStatus,
      commandExitCode: effectResult.commandExitCode,
      ...(effectResult.error === undefined
        ? {}
        : {
          error: create(ErrorSchema, {
            code: ErrorCode.UNAVAILABLE,
            message: effectResult.error,
            retryable: true,
          }),
        }),
    });
    const report = create(ReportBridgeDeliveryResultRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      bridgeUid: invocation.bridgeUid,
      source: invocation.source,
      seq: invocation.seq,
      result,
      idempotencyKey: `complete:${lease.executionLeaseUid}`,
      resultSha256: sha256(canonicalProtoBytes(BridgeDeliveryResultSchema, result)),
    });
    const completion = abortScope(
      signal,
      Math.max(1, timestampMillis(lease.expiresAt!) - timestampMillis(lease.issuedAt!)),
    );
    let responseFrame: Uint8Array;
    try {
      responseFrame = await this.#policy.leaseChannel.exchange(
        canonicalProtoBytes(
          WorkerLeaseExchangeRequestSchema,
          create(WorkerLeaseExchangeRequestSchema, {
            request: { case: "reportBridgeDeliveryResult", value: report },
          }),
        ),
        completion.signal,
      );
    } finally {
      completion.dispose();
    }
    const response = fromBinary(WorkerLeaseExchangeResponseSchema, responseFrame);
    if (
      !Buffer.from(canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, response))
        .equals(responseFrame) ||
      response.response.case !== "reportBridgeDeliveryResult" ||
      response.response.value.bridge === undefined ||
      response.response.value.bridge.bridgeUid !== invocation.bridgeUid ||
      (result.acknowledged
        ? response.response.value.bridge.acknowledgedSeq !== invocation.seq
        : response.response.value.bridge.acknowledgedSeq === invocation.seq)
    ) {
      throw new BridgeWorkerAuthorizationError("BRIDGE_COMPLETION_ACKNOWLEDGEMENT_MISMATCH");
    }
  }

  async #consumeAndValidate(
    executionLeaseFrame: Uint8Array,
    signal: AbortSignal,
  ): Promise<{ readonly lease: ExecutionLease; readonly invocation: BridgeDeliveryInvocation }> {
    signal.throwIfAborted();
    if (!(executionLeaseFrame instanceof Uint8Array) || executionLeaseFrame.byteLength === 0) {
      throw new BridgeWorkerAuthorizationError("MISSING_BRIDGE_EXECUTION_LEASE");
    }
    let lease: ExecutionLease;
    try {
      lease = fromBinary(ExecutionLeaseSchema, executionLeaseFrame);
    } catch {
      throw new BridgeWorkerAuthorizationError("INVALID_BRIDGE_EXECUTION_LEASE");
    }
    if (!Buffer.from(canonicalProtoBytes(ExecutionLeaseSchema, lease)).equals(executionLeaseFrame)) {
      throw new BridgeWorkerAuthorizationError("NON_CANONICAL_BRIDGE_EXECUTION_LEASE");
    }
    this.#validateLease(lease);
    if (this.#consumedLeaseUids.has(lease.executionLeaseUid)) {
      throw new BridgeWorkerAuthorizationError("EXECUTION_LEASE_REPLAYED");
    }
    const request = create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      workerRef: lease.workerRef,
      nonce: lease.nonce,
      hostSignature: lease.hostSignature,
    });
    const consumeDeadline = abortScope(
      signal,
      timestampMillis(lease.expiresAt!) -
        (this.#policy.now ?? (() => new Date()))().getTime(),
    );
    let responseFrame: Uint8Array;
    try {
      responseFrame = await this.#policy.leaseChannel.exchange(canonicalProtoBytes(
        WorkerLeaseExchangeRequestSchema,
        create(WorkerLeaseExchangeRequestSchema, {
          request: { case: "consume", value: request },
        }),
      ), consumeDeadline.signal);
    } catch {
      throw new BridgeWorkerAuthorizationError("EXECUTION_LEASE_CONSUME_REJECTED");
    } finally {
      consumeDeadline.dispose();
    }
    let exchange;
    try {
      exchange = fromBinary(WorkerLeaseExchangeResponseSchema, responseFrame);
    } catch {
      throw new BridgeWorkerAuthorizationError("INVALID_CONSUME_RESPONSE");
    }
    if (
      exchange.response.case !== "consume" ||
      exchange.response.value.state !== ExecutionLeaseState.CONSUMED ||
      exchange.response.value.consumedAt === undefined ||
      exchange.response.value.lease === undefined ||
      exchange.response.value.bridgeDeliveryInvocation === undefined ||
      !equals(ExecutionLeaseSchema, exchange.response.value.lease, lease)
    ) {
      throw new BridgeWorkerAuthorizationError("EXECUTION_LEASE_STATE_CONFLICT");
    }
    const invocation = exchange.response.value.bridgeDeliveryInvocation;
    this.#validateInvocation(lease, invocation);
    this.#consumedLeaseUids.add(lease.executionLeaseUid);
    return { lease, invocation };
  }

  #validateLease(lease: ExecutionLease): void {
    if (
      !/^exl_[0-9a-f]{32}$/.test(lease.executionLeaseUid) ||
      !/^pri_[0-9a-f]{32}$/.test(lease.principalUid) ||
      !/^prt_[0-9a-f]{32}$/.test(lease.participantUid) ||
      lease.bridgeUid === undefined ||
      !/^brg_[0-9a-f]{32}$/.test(lease.bridgeUid)
    ) {
      throw new BridgeWorkerAuthorizationError("BRIDGE_EXECUTION_LEASE_IDENTITY_INVALID");
    }
    if (
      lease.purpose !== ExecutionLeasePurpose.BRIDGE_WEBHOOK &&
      lease.purpose !== ExecutionLeasePurpose.BRIDGE_COMMAND
    ) {
      throw new BridgeWorkerAuthorizationError("BRIDGE_EXECUTION_LEASE_BINDING_MISMATCH");
    }
    if (
      lease.workerRef !== this.#policy.workerRef ||
      lease.agentSessionUid !== undefined ||
      lease.dispatchUid !== undefined ||
      lease.turnUid !== undefined ||
      lease.workItemUid !== undefined ||
      lease.workAttemptUid !== undefined ||
      lease.operationInputSha256 === undefined
    ) {
      throw new BridgeWorkerAuthorizationError("BRIDGE_EXECUTION_LEASE_BINDING_MISMATCH");
    }
    if (lease.nonce.byteLength < SHA256_BYTES) {
      throw new BridgeWorkerAuthorizationError("INVALID_EXECUTION_NONCE");
    }
    if (lease.contextManifest === undefined || lease.authority === undefined) {
      throw new BridgeWorkerAuthorizationError("INVALID_EXECUTION_LEASE_DIGESTS");
    }
    const clearedManifest = create(ContextManifestSchema, {
      ...lease.contextManifest,
      canonicalSha256: new Uint8Array(),
    });
    const manifestDigest = sha256(canonicalProtoBytes(ContextManifestSchema, clearedManifest));
    const authorityDigest = sha256(canonicalProtoBytes(ExecutionAuthoritySchema, lease.authority));
    if (
      !Buffer.from(lease.contextManifest.canonicalSha256).equals(manifestDigest) ||
      !Buffer.from(lease.contextManifestSha256).equals(manifestDigest) ||
      !Buffer.from(lease.authoritySha256).equals(authorityDigest)
    ) {
      throw new BridgeWorkerAuthorizationError("INVALID_EXECUTION_LEASE_DIGESTS");
    }
    if (lease.issuedAt === undefined || lease.expiresAt === undefined) {
      throw new BridgeWorkerAuthorizationError("INVALID_EXECUTION_LEASE_TIME");
    }
    const issuedAt = timestampMillis(lease.issuedAt);
    const expiresAt = timestampMillis(lease.expiresAt);
    const now = (this.#policy.now ?? (() => new Date()))().getTime();
    if (issuedAt > now || expiresAt <= issuedAt || expiresAt <= now) {
      throw new BridgeWorkerAuthorizationError("EXECUTION_LEASE_EXPIRED");
    }
    const clearedLease = create(ExecutionLeaseSchema, {
      ...lease,
      hostSignature: new Uint8Array(),
    });
    if (!verifySessionAuthSignature(
      this.#policy.hostSigningKey,
      Buffer.concat([
        LEASE_SIGNATURE_DOMAIN,
        canonicalProtoBytes(ExecutionLeaseSchema, clearedLease),
      ]),
      lease.hostSignature,
    )) {
      throw new BridgeWorkerAuthorizationError("INVALID_EXECUTION_LEASE_SIGNATURE");
    }
  }

  #validateInvocation(lease: ExecutionLease, invocation: BridgeDeliveryInvocation): void {
    if (
      invocation.source === undefined ||
      invocation.destination === undefined ||
      invocation.bridgeUid !== lease.bridgeUid ||
      invocation.seq < 1n ||
      invocation.canonicalBody.byteLength === 0 ||
      invocation.bodySha256.byteLength !== SHA256_BYTES ||
      !timingSafeEqual(invocation.bodySha256, sha256(invocation.canonicalBody))
    ) {
      throw new BridgeWorkerAuthorizationError("BRIDGE_BODY_DIGEST_MISMATCH");
    }
    const purposeRef = lease.purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK
      ? "BRIDGE_WEBHOOK" as const
      : "BRIDGE_COMMAND" as const;
    const expectedInput = bridgeDeliveryOperationInputSha256({
      bridgeUid: invocation.bridgeUid,
      source: invocation.source,
      seq: invocation.seq,
      purpose: purposeRef,
      bodySha256: invocation.bodySha256,
      idempotencyKey: invocation.idempotencyKey,
      destination: invocation.destination,
      headers: invocation.headers,
    });
    if (!timingSafeEqual(lease.operationInputSha256!, expectedInput)) {
      throw new BridgeWorkerAuthorizationError("BRIDGE_OPERATION_INPUT_MISMATCH");
    }
  }

  async #deliverWebhook(
    invocation: BridgeDeliveryInvocation,
    signal: AbortSignal,
    leaseDeadlineMs: number,
  ): Promise<BridgeEffectResult> {
    const destination = invocation.destination!.destination;
    if (destination.case !== "webhook") return failure("destination_mismatch");
    let url: URL;
    try { url = new URL(destination.value.httpsUrl); }
    catch { return failure("invalid_url"); }
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
      return failure("invalid_url");
    }
    const remainingMs = leaseDeadlineMs -
      (this.#policy.now ?? (() => new Date()))().getTime();
    if (remainingMs <= 0) return failure("timeout");
    const deadline = abortScope(signal, remainingMs);
    try {
      let addresses: Array<{ address: string; family: number }>;
      try { addresses = await resolveAddresses(url.hostname, deadline.signal); }
      catch {
        return failure(deadline.timedOut() ? "timeout" : signal.aborted ? "aborted" : "dns_failure");
      }
      if (
        addresses.length === 0 ||
        addresses.some(({ address }) =>
          blockedAddress(address) && !this.#policy.allowAddress(url, address)
        )
      ) return failure("destination_address_denied");
      const pinned = addresses[0]!;
      const headers: Record<string, string> = { ...invocation.headers };
      if (destination.value.signingSecretRef !== undefined) {
        const resolver = this.#policy.resolveSigningSecret;
        if (resolver === undefined) return failure("signing_secret_unavailable");
        let secret: Uint8Array;
        try { secret = await resolver(destination.value.signingSecretRef, deadline.signal); }
        catch {
          return failure(deadline.timedOut()
            ? "timeout"
            : signal.aborted ? "aborted" : "signing_secret_unavailable");
        }
        const timestamp = headers["Spaces-Delivery-Timestamp"]!;
        const mac = createHmac("sha256", secret)
          .update("spaces.v1/bridge-webhook")
          .update(Uint8Array.of(0))
          .update(timestamp)
          .update(Uint8Array.of(0))
          .update(invocation.idempotencyKey)
          .update(Uint8Array.of(0))
          .update(invocation.bodySha256)
          .digest("hex");
        headers["Spaces-Signature"] = `v1=${mac}`;
      }
      if (deadline.signal.aborted) {
        return failure(deadline.timedOut() ? "timeout" : "aborted");
      }
      return await new Promise<BridgeEffectResult>((resolve) => {
        let settled = false;
        let transportFailed = false;
        let response: import("node:http").IncomingMessage | undefined;
        const finish = (result: BridgeEffectResult) => {
          if (settled) return;
          settled = true;
          deadline.signal.removeEventListener("abort", abortRequest);
          resolve(result);
        };
        const request = httpsRequest(url, {
          method: "POST",
          headers,
          agent: false,
          signal: deadline.signal,
          lookup(_hostname, _options, callback) {
            callback(null, pinned.address, pinned.family);
          },
        }, (incoming) => {
          response = incoming;
          let retained = 0;
          incoming.on("data", (chunk: Buffer) => {
            retained += Math.min(
              chunk.byteLength,
              Math.max(0, this.#policy.maximumResponseDiagnosticBytes - retained),
            );
          });
          incoming.on("end", () => finish({
            acknowledged: incoming.statusCode !== undefined &&
              incoming.statusCode >= 200 && incoming.statusCode <= 299,
            ...(incoming.statusCode === undefined ? {} : { httpStatus: incoming.statusCode }),
          }));
          incoming.on("error", () => {
            transportFailed = true;
            request.destroy();
          });
          incoming.on("aborted", () => {
            transportFailed = true;
            request.destroy();
          });
          incoming.on("close", () => {
            if (!incoming.complete && !deadline.signal.aborted) {
              transportFailed = true;
              request.destroy();
            }
          });
        });
        const abortRequest = () => {
          if (settled) return;
          response?.destroy();
          request.destroy();
        };
        deadline.signal.addEventListener("abort", abortRequest, { once: true });
        request.on("error", () => {
          transportFailed = true;
        });
        request.on("close", () => {
          if (deadline.signal.aborted) {
            finish(failure(deadline.timedOut() ? "timeout" : "aborted"));
          } else if (transportFailed) {
            finish(failure("transport_failure"));
          }
        });
        if (deadline.signal.aborted) abortRequest();
        request.end(invocation.canonicalBody);
      });
    } finally {
      deadline.dispose();
    }
  }

  async #deliverCommand(
    invocation: BridgeDeliveryInvocation,
    signal: AbortSignal,
    leaseDeadlineMs: number,
  ): Promise<BridgeEffectResult> {
    const destination = invocation.destination!.destination;
    const command = destination.case === "command" ? destination.value.command : undefined;
    if (
      command === undefined || command.command.length === 0 ||
      command.workingDirectoryPath === undefined || command.timeoutMs <= 0n
    ) return failure("invalid_command");
    if (signal.aborted) return failure("aborted");
    const remainingMs = leaseDeadlineMs -
      (this.#policy.now ?? (() => new Date()))().getTime();
    if (remainingMs <= 0) return failure("timeout");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.command, {
        cwd: command.workingDirectoryPath,
        shell: true,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      return failure("command_spawn_failure");
    }
    child.stdout?.resume();
    child.stderr?.resume();
    child.stdin?.end(invocation.canonicalBody);
    let timedOut = false;
    let terminating = false;
    const terminate = () => {
      if (terminating || child.exitCode !== null || child.signalCode !== null) return;
      terminating = true;
      try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already absent */ }
    };
    const abort = () => terminate();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.min(Number(command.timeoutMs), remainingMs));
    const force = setTimeout(() => {
      if (terminating && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already absent */ }
      }
    }, Math.min(Number(command.timeoutMs), remainingMs) + this.#policy.commandTerminationGraceMs);
    const result = await new Promise<BridgeEffectResult>((resolve) => {
      child.once("error", () => resolve(failure("command_spawn_failure")));
      child.once("close", (code) => resolve({
        acknowledged: !signal.aborted && !timedOut && code === 0,
        ...(code === null ? {} : { commandExitCode: code }),
        ...((signal.aborted || timedOut) ? { error: signal.aborted ? "aborted" : "timeout" } : {}),
      }));
    });
    clearTimeout(timeout);
    clearTimeout(force);
    signal.removeEventListener("abort", abort);
    return result;
  }
}

export class BridgeWorkerAuthorizationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BridgeWorkerAuthorizationError";
  }
}

/** Digest-bound private Bridge invocation covered by ExecutionLease.operation_input_sha256. */
function sha256(value: Uint8Array): Uint8Array {
  return createHash("sha256").update(value).digest();
}

function timestampMillis(value: { seconds: bigint; nanos: number }): number {
  return Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
}

async function resolveAddresses(
  hostname: string,
  signal: AbortSignal,
): Promise<Array<{ address: string; family: number }>> {
  const family = isIP(hostname);
  if (family !== 0) return [{ address: hostname, family }];
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const [ipv4, ipv6] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    signal.throwIfAborted();
    const addresses = [
      ...(ipv4.status === "fulfilled"
        ? ipv4.value.map((address) => ({ address, family: 4 }))
        : []),
      ...(ipv6.status === "fulfilled"
        ? ipv6.value.map((address) => ({ address, family: 6 }))
        : []),
    ];
    if (addresses.length === 0) {
      throw ipv4.status === "rejected" ? ipv4.reason : ipv6.status === "rejected"
        ? ipv6.reason
        : new Error("DNS returned no addresses");
    }
    return addresses;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function abortScope(parent: AbortSignal, timeoutMs: number): {
  readonly signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
} {
  const controller = new AbortController();
  let didTimeOut = false;
  const abortFromParent = () => controller.abort(parent.reason);
  parent.addEventListener("abort", abortFromParent, { once: true });
  const timeout = setTimeout(() => {
    didTimeOut = true;
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, Math.min(timeoutMs, 0x7fff_ffff));
  if (parent.aborted) abortFromParent();
  return {
    signal: controller.signal,
    timedOut: () => didTimeOut,
    dispose() {
      clearTimeout(timeout);
      parent.removeEventListener("abort", abortFromParent);
    },
  };
}

export function defaultBridgeAddressPolicy(_url: URL, address: string): boolean {
  return !blockedAddress(address);
}

function failure(error: string): BridgeEffectResult {
  return { acknowledged: false, error };
}

function blockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number, number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19));
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith("::ffff:")) return blockedAddress(normalized.slice(7));
    return normalized === "::" || normalized === "::1" ||
      /^fe[89ab]/.test(normalized) || normalized.startsWith("fc") ||
      normalized.startsWith("fd") || normalized.startsWith("ff");
  }
  return true;
}

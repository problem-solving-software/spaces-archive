import { create, fromBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  AgentProviderSessionPersistence,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  ProviderTurnCleanupCommandSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
  type RecordAgentTurnProviderTerminalResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
  CODEX_LOCAL_USER_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  decodeInstalledCodexSeal,
  INSTALLED_CODEX_SEAL_BYTES,
} from "../../shared/ts/installed-codex-seal.ts";
import { validateInstalledProviderSeal } from "./dlctx-provider-seal.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import type { ProviderTurnCleanupLedger } from "./provider-turn-cleanup-service.ts";
import { HostProviderTurnCleanupService } from "./provider-turn-cleanup-service.ts";

export const NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES = 1024 * 1024;
export const NATIVE_PROVIDER_TURN_CLEANUP_ENVELOPE_VERSION = 2;
const NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES = 4;
const PROVIDER_STATE_REFS = [
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
  CODEX_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
] as const;
const NATIVE_PROVIDER_TURN_CLEANUP_MAX_PROVIDER_STATE_REF_BYTES = Math.max(
  ...PROVIDER_STATE_REFS.map((value) => new TextEncoder().encode(value).byteLength),
);
export const NATIVE_PROVIDER_TURN_CLEANUP_PREFIX_BYTES =
  NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES +
  NATIVE_PROVIDER_TURN_CLEANUP_MAX_PROVIDER_STATE_REF_BYTES +
  INSTALLED_CODEX_SEAL_BYTES;
export const NATIVE_PROVIDER_TURN_CLEANUP_MAX_ENVELOPE_BYTES =
  NATIVE_PROVIDER_TURN_CLEANUP_PREFIX_BYTES +
  NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES;

export interface NativeProviderTurnCleanupEnvelope {
  readonly providerStateRef: string;
  readonly installedCodexSeal: Uint8Array;
  readonly command: Uint8Array;
}

export function encodeNativeProviderTurnCleanupEnvelope(
  envelope: NativeProviderTurnCleanupEnvelope,
): Uint8Array {
  const providerStateRef = requireProviderStateRef(envelope.providerStateRef);
  decodeInstalledCodexSeal(envelope.installedCodexSeal);
  if (
    envelope.command.byteLength === 0 ||
    envelope.command.byteLength > NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES
  ) {
    throw new Error("provider cleanup command exceeds its transport bound");
  }
  const prefixBytes = NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES +
    providerStateRef.byteLength + INSTALLED_CODEX_SEAL_BYTES;
  const encoded = new Uint8Array(
    prefixBytes + envelope.command.byteLength,
  );
  const view = new DataView(encoded.buffer);
  view.setUint16(0, NATIVE_PROVIDER_TURN_CLEANUP_ENVELOPE_VERSION, false);
  view.setUint16(2, providerStateRef.byteLength, false);
  encoded.set(providerStateRef, NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES);
  encoded.set(
    envelope.installedCodexSeal,
    NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES + providerStateRef.byteLength,
  );
  encoded.set(envelope.command, prefixBytes);
  return encoded;
}

export function decodeNativeProviderTurnCleanupEnvelope(
  encoded: Uint8Array,
): NativeProviderTurnCleanupEnvelope {
  if (
    encoded.byteLength <= NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES +
      INSTALLED_CODEX_SEAL_BYTES ||
    encoded.byteLength > NATIVE_PROVIDER_TURN_CLEANUP_MAX_ENVELOPE_BYTES
  ) {
    throw new Error("provider cleanup envelope exceeds its transport bound");
  }
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const version = view.getUint16(0, false);
  const providerStateRefLength = view.getUint16(2, false);
  if (
    version !== NATIVE_PROVIDER_TURN_CLEANUP_ENVELOPE_VERSION ||
    providerStateRefLength === 0 ||
    providerStateRefLength > NATIVE_PROVIDER_TURN_CLEANUP_MAX_PROVIDER_STATE_REF_BYTES ||
    encoded.byteLength <= NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES +
      providerStateRefLength + INSTALLED_CODEX_SEAL_BYTES
  ) {
    throw new Error("provider cleanup envelope is malformed");
  }
  const providerStateRefOffset = NATIVE_PROVIDER_TURN_CLEANUP_HEADER_BYTES;
  const sealOffset = providerStateRefOffset + providerStateRefLength;
  const providerStateRef = new TextDecoder("utf-8", { fatal: true }).decode(
    encoded.subarray(providerStateRefOffset, sealOffset),
  );
  requireProviderStateRef(providerStateRef);
  const installedCodexSeal = encoded.slice(
    sealOffset,
    sealOffset + INSTALLED_CODEX_SEAL_BYTES,
  );
  decodeInstalledCodexSeal(installedCodexSeal);
  return {
    providerStateRef,
    installedCodexSeal,
    command: encoded.slice(sealOffset + INSTALLED_CODEX_SEAL_BYTES),
  };
}

function requireProviderStateRef(value: string): Uint8Array {
  if (!(PROVIDER_STATE_REFS as readonly string[]).includes(value)) {
    throw new Error("provider cleanup selector is unknown");
  }
  return new TextEncoder().encode(value);
}

export interface ProviderTurnCleanupTransport {
  /**
   * Runs one authenticated cleanup-only Worker child. The transport must not
   * allocate or mutate an execution generation.
   */
  cleanup(command: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface NativeProviderCleanupBridge {
  workerProviderCleanup(body: Uint8Array): Promise<Uint8Array>;
}

export class NativeHostBridgeProviderCleanupTransport
  implements ProviderTurnCleanupTransport {
  readonly #bridge: NativeProviderCleanupBridge;

  constructor(bridge: NativeProviderCleanupBridge) {
    this.#bridge = bridge;
  }

  cleanup(command: Uint8Array): Promise<Uint8Array> {
    return this.#bridge.workerProviderCleanup(command);
  }
}

export class NativeProviderTurnCleanup {
  readonly #ledger: ProviderTurnCleanupLedger;
  readonly #service: HostProviderTurnCleanupService;
  readonly #transport: ProviderTurnCleanupTransport;

  constructor(
    ledger: ProviderTurnCleanupLedger,
    service: HostProviderTurnCleanupService,
    transport: ProviderTurnCleanupTransport,
  ) {
    this.#ledger = ledger;
    this.#service = service;
    this.#transport = transport;
  }

  async acquire(
    predecessorExecutionLeaseUid: string,
    idempotencyKey: string,
  ): Promise<RecordAgentTurnProviderTerminalResponse> {
    const predecessor = this.#ledger.findExecutionLease(predecessorExecutionLeaseUid);
    const turnUid = predecessor?.lease.turnUid;
    if (
      predecessor === undefined ||
      predecessor.state !== ExecutionLeaseState.REVOKED ||
      turnUid === undefined ||
      turnUid.length === 0
    ) {
      throw new Error("provider cleanup predecessor is not revoked");
    }
    const binding = this.#ledger.findAgentTurnProviderBinding(turnUid);
    if (
      binding === undefined ||
      binding.establishingExecutionLeaseUid !== predecessorExecutionLeaseUid
    ) {
      throw new Error("provider cleanup binding is unavailable");
    }
    const session = this.#ledger.findAgentSession(binding.agentSessionUid);
    if (
      session === undefined ||
      binding.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      session.providerStateRef !== binding.providerStateRef ||
      session.providerSessionRef !== binding.providerSessionRef ||
      (session.providerStateRef !== CODEX_PERSISTENT_PROVIDER_STATE_REF &&
        session.providerStateRef !== CODEX_LOCAL_USER_PROVIDER_STATE_REF &&
        session.providerStateRef !== CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF &&
        session.providerStateRef !== CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF) ||
      session.harnessRef.length === 0 ||
      session.providerRef.length === 0
    ) {
      throw new Error("provider cleanup session is unavailable");
    }
    const replay = this.#ledger.findAgentTurnProviderTerminalResponse?.(
      turnUid,
      predecessorExecutionLeaseUid,
      idempotencyKey,
    );
    if (replay !== undefined) return replay;
    const generationSeal = this.#ledger
      .findExecutionLeaseWorkerGenerationSeal?.(predecessorExecutionLeaseUid);
    if (
      generationSeal === undefined ||
      generationSeal.workerGeneration < 1n ||
      generationSeal.seal === undefined ||
      generationSeal.sealSha256 === undefined
    ) {
      throw new Error("provider cleanup predecessor Codex seal is unavailable");
    }
    const provider = generationSeal.provider ?? "openai.codex-app-server";
    try {
      validateInstalledProviderSeal(provider, generationSeal.seal, generationSeal.sealSha256);
    } catch (error) {
      throw new Error("provider cleanup predecessor provider seal is invalid", {
        cause: error,
      });
    }
    const bindingBytes = canonicalProtoBytes(AgentTurnProviderBindingSchema, binding);
    const command = create(ProviderTurnCleanupCommandSchema, {
      predecessorExecutionLeaseUid,
      binding,
      providerTurnBindingSha256: createHash("sha256").update(bindingBytes).digest(),
      harnessRef: session.harnessRef,
      providerRef: session.providerRef,
      idempotencyKey,
    });
    const commandBytes = canonicalProtoBytes(ProviderTurnCleanupCommandSchema, command);
    if (commandBytes.byteLength > NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES) {
      throw new Error("provider cleanup command exceeds its transport bound");
    }
    const resultBytes = await this.#transport.cleanup(
      encodeNativeProviderTurnCleanupEnvelope({
        providerStateRef: session.providerStateRef,
        installedCodexSeal: generationSeal.seal,
        command: commandBytes,
      }),
    );
    if (
      resultBytes.byteLength === 0 ||
      resultBytes.byteLength > NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES
    ) {
      throw new Error("provider cleanup result exceeds its transport bound");
    }
    const request = fromBinary(RecordAgentTurnProviderTerminalRequestSchema, resultBytes);
    if (
      !bytesEqual(
        resultBytes,
        canonicalProtoBytes(RecordAgentTurnProviderTerminalRequestSchema, request),
      )
    ) {
      throw new Error("provider cleanup result is noncanonical");
    }
    return this.#service.recordAgentTurnProviderTerminal(request);
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

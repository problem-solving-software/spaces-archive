import { validProviderModelCatalogue, type ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type {
  LocalHarnessAuthenticationPresenceConsumeResponse,
  WorkerHarnessAuthenticationStatusResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  LocalHarnessAuthenticationPresenceConsumeRequestSchema,
  LocalHarnessAuthenticationPresenceConsumeResponseSchema,
  WorkerHarnessAccountProbeRequestSchema,
  WorkerHarnessAccountProbeResponseSchema,
  WorkerHarnessAuthenticationStartRequestSchema,
  WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationStartState,
  WorkerHarnessAuthenticationCancelRequestSchema,
  WorkerHarnessAuthenticationCancelResponseSchema,
  WorkerHarnessAuthenticationStatusRequestSchema,
  WorkerHarnessAuthenticationStatusResponseSchema,
  WorkerHarnessAuthenticationStatusState,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  encodeClaudeCodeAccountProbeRequestBody,
  encodeClaudeCodeEnrollmentStartRequestBody,
} from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import {
  validateClaudeAccountProbeFrame,
  validateClaudeEnrollmentStartFrame,
} from "./native-host-bridge-claude-code-operation.ts";
import {
  type CodexWorkerCancelRequest,
  type CodexWorkerCancelResult,
  type CodexWorkerControl,
  type CodexWorkerPollResult,
  type CodexWorkerProbeAccountResult,
  type CodexWorkerStartResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
  CODEX_HARNESS_REF,
  CODEX_LOGIN_MODE_REF,
  CODEX_PROFILE_REF,
} from "../../shared/ts/codex-enrollment-state.ts";
import {
  NativeHostBridgeKind,
  NativeHostBridgeOperation,
  NativeHostBridgeStatus,
} from "./native-host-bridge-protocol.ts";

export interface NativeHostEnrollmentTransport {
  requestAsync(
    operation: NativeHostBridgeOperation,
    body: Uint8Array,
  ): Promise<Uint8Array>;
  controlRequest(
    operation: NativeHostBridgeOperation,
    body: Uint8Array,
  ): Promise<Uint8Array>;
}

export interface NativeHarnessPresenceRequest {
  readonly hostUid: string;
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly requestSha256: Uint8Array;
}

export interface NativeClaudeCodeEnrollmentStartRequest {
  readonly generation: number;
  readonly harnessRef: typeof CLAUDE_CODE_HARNESS_REF;
  readonly providerStateRef: typeof CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
  readonly modeRef: "auth.host_login";
  readonly sealSha256: Uint8Array;
}

export interface NativeClaudeCodeAccountProbeRequest {
  readonly generation: number;
  readonly harnessRef: typeof CLAUDE_CODE_HARNESS_REF;
  /** Either admitted account source. Login above stays bound to the managed selector alone. */
  readonly providerStateRef:
    | typeof CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF
    | typeof CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF;
  readonly sealSha256: Uint8Array;
}

export type NativeHostEnrollmentBeginRequest =
  | Parameters<CodexWorkerControl["begin"]>[0]
  | NativeClaudeCodeEnrollmentStartRequest;

export type NativeHostEnrollmentProbeRequest =
  | Parameters<CodexWorkerControl["probeAccount"]>[0]
  | NativeClaudeCodeAccountProbeRequest;

/**
 * The only Host-side adapter for the closed operation-20..24 bridge.
 * Generated protobuf bytes cross the native boundary unchanged; this class
 * owns lane selection and converts validated private replies to the narrow
 * CodexWorkerControl seam.
 */
export class NativeHostEnrollmentBridge implements CodexWorkerControl {
  constructor(readonly transport: NativeHostEnrollmentTransport) {}

  async begin(request: NativeHostEnrollmentBeginRequest): Promise<CodexWorkerStartResult> {
    if (isClaudeBeginRequest(request)) {
      const response = await this.transport.requestAsync(
        NativeHostBridgeOperation.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT,
        encodeClaudeCodeEnrollmentStartRequestBody({
          generation: generationBigInt(request.generation),
          sealSha256: request.sealSha256,
        }),
      );
      validateClaudeEnrollmentStartFrame(
        NativeHostBridgeKind.RESPONSE,
        NativeHostBridgeOperation.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT,
        NativeHostBridgeStatus.OK,
        response,
      );
      const decoded = fromBinary(WorkerHarnessAuthenticationStartResponseSchema, response);
      const expiresAt = timestampMilliseconds(decoded.expiresAt);
      if (!Number.isSafeInteger(expiresAt)) throw new Error("invalid Claude enrollment start response");
      if (decoded.state === WorkerHarnessAuthenticationStartState.WAITING_FOR_USER) {
        if (decoded.authorizationUrl === undefined) throw new Error("invalid Claude enrollment start response");
        return {
          authenticationRef: decoded.authenticationRef,
          state: "WAITING_FOR_USER",
          authorizationUrl: decoded.authorizationUrl,
          expiresAt,
        };
      }
      return {
        authenticationRef: decoded.authenticationRef,
        state: "ACCOUNT_ALREADY_PRESENT",
        ...(decoded.accountDisplayName === undefined ? {} : { accountDisplayName: decoded.accountDisplayName }),
        expiresAt,
      };
    }
    if (!isCodexBeginRequest(request)) throw new Error("invalid enrollment begin request");
    const body = toBinary(WorkerHarnessAuthenticationStartRequestSchema, create(
      WorkerHarnessAuthenticationStartRequestSchema,
      {
        generation: generationBigInt(request.generation),
        harnessRef: request.harnessRef,
        providerStateRef: request.providerStateRef,
        modeRef: request.modeRef,
        sealSha256: request.sealSha256,
      },
    ));
    const response = fromBinary(
      WorkerHarnessAuthenticationStartResponseSchema,
      await this.transport.requestAsync(NativeHostBridgeOperation.WORKER_BEGIN_CODEX_ENROLLMENT, body),
    );
    const expiresAt = timestampMilliseconds(response.expiresAt);
    if (!response.authenticationRef || !Number.isSafeInteger(expiresAt)) throw new Error("invalid enrollment start response");
    if (response.state === WorkerHarnessAuthenticationStartState.WAITING_FOR_USER) {
      if (!response.authorizationUrl || response.accountDisplayName !== undefined) throw new Error("invalid enrollment start response");
      return { authenticationRef: response.authenticationRef, state: "WAITING_FOR_USER", authorizationUrl: response.authorizationUrl, expiresAt };
    }
    if (response.state === WorkerHarnessAuthenticationStartState.ACCOUNT_ALREADY_PRESENT) {
      if (response.authorizationUrl !== undefined) throw new Error("invalid enrollment start response");
      return { authenticationRef: response.authenticationRef, state: "ACCOUNT_ALREADY_PRESENT", ...(response.accountDisplayName === undefined ? {} : { accountDisplayName: response.accountDisplayName }), expiresAt };
    }
    throw new Error("invalid enrollment start state");
  }

  async cancel(request: CodexWorkerCancelRequest): Promise<CodexWorkerCancelResult> {
    const body = toBinary(WorkerHarnessAuthenticationCancelRequestSchema, create(
      WorkerHarnessAuthenticationCancelRequestSchema,
      {
        generation: BigInt(request.generation),
        ...(request.authenticationRef === undefined ? {} : { authenticationRef: request.authenticationRef }),
      },
    ));
    const response = fromBinary(
      WorkerHarnessAuthenticationCancelResponseSchema,
      await this.transport.controlRequest(NativeHostBridgeOperation.WORKER_CANCEL_CODEX_ENROLLMENT, body),
    );
    const generation = safeNumber(response.generation);
    if (generation !== request.generation || !response.reaped ||
      response.authenticationRef !== request.authenticationRef) {
      throw new Error("invalid enrollment cancel response");
    }
    return {
      generation,
      ...(response.authenticationRef === undefined ? {} : { authenticationRef: response.authenticationRef }),
      reaped: true,
    };
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]): Promise<CodexWorkerPollResult> {
    const body = toBinary(WorkerHarnessAuthenticationStatusRequestSchema, create(
      WorkerHarnessAuthenticationStatusRequestSchema,
      {
        generation: BigInt(request.generation),
        authenticationRef: request.authenticationRef,
        acknowledgeTerminal: request.acknowledgeTerminal,
      },
    ));
    const response = fromBinary(
      WorkerHarnessAuthenticationStatusResponseSchema,
      await this.transport.controlRequest(NativeHostBridgeOperation.WORKER_POLL_HARNESS_AUTHENTICATION, body),
    );
    return decodePoll(response, request);
  }

  async probeAccount(request: NativeHostEnrollmentProbeRequest): Promise<CodexWorkerProbeAccountResult> {
    if (isClaudeProbeRequest(request)) {
      const body = encodeClaudeCodeAccountProbeRequestBody({
        generation: generationBigInt(request.generation),
        sealSha256: request.sealSha256,
        providerStateRef: request.providerStateRef,
      });
      const response = await this.transport.requestAsync(
        NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT, body,
      );
      validateClaudeAccountProbeFrame(
        NativeHostBridgeKind.RESPONSE,
        NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT,
        NativeHostBridgeStatus.OK,
        response,
      );
      const account = fromBinary(WorkerHarnessAccountProbeResponseSchema, response);
      return {
        accountPresent: account.accountPresent,
        ...(account.accountDisplayName === undefined ? {} : { accountDisplayName: account.accountDisplayName }),
      };
    }
    if (!isCodexProbeRequest(request)) throw new Error("invalid enrollment probe request");
    const body = toBinary(WorkerHarnessAccountProbeRequestSchema, create(
      WorkerHarnessAccountProbeRequestSchema,
      {
        generation: generationBigInt(request.generation),
        harnessRef: request.harnessRef,
        providerStateRef: request.providerStateRef,
        sealSha256: request.sealSha256,
      },
    ));
    const response = fromBinary(
      WorkerHarnessAccountProbeResponseSchema,
      await this.transport.requestAsync(NativeHostBridgeOperation.WORKER_PROBE_CODEX_ACCOUNT, body),
    );
    if (!response.accountPresent && response.accountDisplayName !== undefined) throw new Error("invalid account probe response");
    const modelCatalogue = { models: response.models, modelCatalogueErrorRef: response.modelCatalogueErrorRef } as ProviderModelCatalogue;
    if (!validProviderModelCatalogue(modelCatalogue, "openai")
      || (!response.accountPresent && (response.models.length !== 0 || response.modelCatalogueErrorRef !== undefined))) {
      throw new Error("invalid model catalogue response");
    }
    return {
      accountPresent: response.accountPresent,
      modelCatalogue,
      ...(response.accountDisplayName === undefined ? {} : { accountDisplayName: response.accountDisplayName }),
    };
  }

  async consumePresence(request: NativeHarnessPresenceRequest): Promise<LocalHarnessAuthenticationPresenceConsumeResponse> {
    const body = toBinary(LocalHarnessAuthenticationPresenceConsumeRequestSchema, create(
      LocalHarnessAuthenticationPresenceConsumeRequestSchema,
      {
        hostUid: request.hostUid,
        principalUid: request.principalUid,
        sessionUid: request.sessionUid,
        ...(request.clientUid === undefined ? {} : { clientUid: request.clientUid }),
        requestSha256: request.requestSha256,
      },
    ));
    const response = fromBinary(
      LocalHarnessAuthenticationPresenceConsumeResponseSchema,
      await this.transport.requestAsync(NativeHostBridgeOperation.CONSUME_LOCAL_HARNESS_AUTHENTICATION_PRESENCE, body),
    );
    if (response.challengeNonce.byteLength !== 32 || response.uiPeerSha256.byteLength !== 32 ||
      response.authorizationMethodRef !== "local_authentication.device_owner/1" ||
      response.issuedAt === undefined || response.expiresAt === undefined ||
      timestampMilliseconds(response.expiresAt) <= timestampMilliseconds(response.issuedAt) ||
      timestampMilliseconds(response.expiresAt) - timestampMilliseconds(response.issuedAt) > 30_000) {
      throw new Error("invalid presence response");
    }
    return response;
  }
}

function generationBigInt(value: number): bigint {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("invalid enrollment generation");
  return BigInt(value);
}

function isClaudeBeginRequest(
  request: NativeHostEnrollmentBeginRequest,
): request is NativeClaudeCodeEnrollmentStartRequest {
  return request.harnessRef === CLAUDE_CODE_HARNESS_REF &&
    request.providerStateRef === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF &&
    request.modeRef === "auth.host_login";
}

function isCodexBeginRequest(
  request: NativeHostEnrollmentBeginRequest,
): request is Parameters<CodexWorkerControl["begin"]>[0] {
  return request.harnessRef === CODEX_HARNESS_REF &&
    request.providerStateRef === CODEX_PROFILE_REF &&
    request.modeRef === CODEX_LOGIN_MODE_REF;
}

function isClaudeProbeRequest(
  request: NativeHostEnrollmentProbeRequest,
): request is NativeClaudeCodeAccountProbeRequest {
  return request.harnessRef === CLAUDE_CODE_HARNESS_REF &&
    (request.providerStateRef === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF ||
      request.providerStateRef === CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF);
}

function isCodexProbeRequest(
  request: NativeHostEnrollmentProbeRequest,
): request is Parameters<CodexWorkerControl["probeAccount"]>[0] {
  return request.harnessRef === CODEX_HARNESS_REF &&
    request.providerStateRef === CODEX_PROFILE_REF;
}

function decodePoll(
  response: WorkerHarnessAuthenticationStatusResponse,
  request: Parameters<CodexWorkerControl["poll"]>[0],
): CodexWorkerPollResult {
  const generation = safeNumber(response.generation);
  if (generation !== request.generation || response.authenticationRef !== request.authenticationRef) throw new Error("invalid enrollment poll response");
  switch (response.state) {
    case WorkerHarnessAuthenticationStatusState.STARTING:
      requirePendingProjection(response);
      return { generation, authenticationRef: request.authenticationRef, state: "STARTING", reaped: false, accountPresent: false };
    case WorkerHarnessAuthenticationStatusState.WAITING_FOR_USER:
      requirePendingProjection(response);
      return { generation, authenticationRef: request.authenticationRef, state: "WAITING_FOR_USER", reaped: false, accountPresent: false };
    case WorkerHarnessAuthenticationStatusState.VERIFYING_ACCOUNT:
      requirePendingProjection(response);
      return { generation, authenticationRef: request.authenticationRef, state: "VERIFYING_ACCOUNT", reaped: false, accountPresent: false };
    case WorkerHarnessAuthenticationStatusState.COMPLETED:
      if (!response.accountPresent || response.reaped !== true || response.failureReasonRef !== undefined) throw new Error("invalid completed enrollment response");
      return { generation, authenticationRef: request.authenticationRef, state: "COMPLETED", reaped: true, accountPresent: true, ...(response.accountDisplayName === undefined ? {} : { accountDisplayName: response.accountDisplayName }) };
    case WorkerHarnessAuthenticationStatusState.CANCELLED:
      if (response.accountPresent || response.accountDisplayName !== undefined || response.failureReasonRef !== undefined || response.reaped !== true) throw new Error("invalid cancelled enrollment response");
      return { generation, authenticationRef: request.authenticationRef, state: "CANCELLED", reaped: true, accountPresent: false };
    case WorkerHarnessAuthenticationStatusState.EXPIRED:
      if (response.accountPresent || response.accountDisplayName !== undefined || response.failureReasonRef !== undefined || response.reaped !== true) throw new Error("invalid expired enrollment response");
      return { generation, authenticationRef: request.authenticationRef, state: "EXPIRED", reaped: true, accountPresent: false };
    case WorkerHarnessAuthenticationStatusState.FAILED:
      if (response.accountPresent || response.accountDisplayName !== undefined ||
        response.failureReasonRef === undefined || response.reaped !== true) {
        throw new Error("invalid failed enrollment response");
      }
      if (![
        "provider_login_failed",
        "account_not_authenticated",
        "provider_protocol_violation",
        "provider_process_exited",
        "provider_unavailable",
      ].includes(response.failureReasonRef)) throw new Error("invalid failed enrollment response");
      return { generation, authenticationRef: request.authenticationRef, state: "FAILED", reaped: true, accountPresent: false, failureReason: response.failureReasonRef as "provider_login_failed" | "account_not_authenticated" | "provider_protocol_violation" | "provider_process_exited" | "provider_unavailable" };
    default:
      throw new Error("invalid enrollment poll state");
  }
}

function requirePendingProjection(response: WorkerHarnessAuthenticationStatusResponse): void {
  if (response.accountPresent || response.accountDisplayName !== undefined ||
    response.failureReasonRef !== undefined || response.reaped) {
    throw new Error("invalid pending enrollment response");
  }
}

function safeNumber(value: bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("invalid enrollment generation");
  return number;
}

function timestampMilliseconds(value: { readonly seconds: bigint; readonly nanos: number } | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value.nanos) || value.nanos < 0 || value.nanos >= 1_000_000_000) return NaN;
  const milliseconds = Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : NaN;
}

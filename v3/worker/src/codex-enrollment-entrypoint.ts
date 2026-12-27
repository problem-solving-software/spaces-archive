import { discoverCodexModels } from "./provider-model-discovery.ts";
import { validProviderModelCatalogue, type ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import { create, fromBinary, type DescMessage, type Message } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { InnerFrameReader, InnerFrameWriter } from "./enrollment-inner-io.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  WorkerHarnessAccountProbeRequestSchema, WorkerHarnessAccountProbeResponseSchema,
  WorkerHarnessAuthenticationCancelRequestSchema, WorkerHarnessAuthenticationCancelResponseSchema,
  WorkerHarnessAuthenticationStartRequestSchema, WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationStartState, WorkerHarnessAuthenticationStatusRequestSchema,
  WorkerHarnessAuthenticationStatusResponseSchema, WorkerHarnessAuthenticationStatusState,
  type WorkerHarnessAccountProbeRequest, type WorkerHarnessAccountProbeResponse,
  type WorkerHarnessAuthenticationCancelRequest, type WorkerHarnessAuthenticationCancelResponse,
  type WorkerHarnessAuthenticationStartRequest, type WorkerHarnessAuthenticationStartResponse,
  type WorkerHarnessAuthenticationStatusRequest, type WorkerHarnessAuthenticationStatusResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalCodexAuthorizationUrl } from "../../shared/ts/codex-authorization-url.ts";
import { CODEX_HARNESS_REF, CODEX_LOGIN_MODE, MAXIMUM_AUTHENTICATION_REF_BYTES } from "./codex-enrollment-protocol.ts";
import { decodeAccountRead, displayAccountName, encodeAccountReadRequest } from "./codex-enrollment-protocol.ts";
import { CodexEnrollmentSession, type EnrollmentSnapshot, type EnrollmentTransport } from "./codex-enrollment-session.ts";
import { createCodexEnrollmentTransport } from "./codex-enrollment-transport.ts";
import { createInstalledCodexTransport } from "./verified-codex-transport.ts";
import { readInstalledCodexSealFromEnvironment } from "./installed-codex-seal.ts";
import { INSTALLED_CODEX_PREFLIGHT_EXECUTABLE } from "./installed-codex-preflight.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";

const MAXIMUM_BODY_BYTES = 1_048_576;
export type EnrollmentInnerOperation = 20 | 21 | 22 | 24;
export type EnrollmentInnerDirection = "request" | "response";

export class CodexEnrollmentEntrypointError extends Error {
  constructor(readonly code = "CODEX_ENROLLMENT_FRAME_INVALID") { super(code); }
}

export function encodeEnrollmentInnerFrame(operation: number, body: Uint8Array): Uint8Array {
  if (![20, 21, 22, 24].includes(operation) || body.byteLength > MAXIMUM_BODY_BYTES) invalid();
  const result = new Uint8Array(6 + body.byteLength);
  const view = new DataView(result.buffer);
  view.setUint16(0, operation, false); view.setUint32(2, body.byteLength, false);
  result.set(body, 6);
  return result;
}

export function decodeEnrollmentInnerFrame(
  bytes: Uint8Array, direction: EnrollmentInnerDirection,
): { readonly operation: EnrollmentInnerOperation; readonly body: Uint8Array } {
  if (bytes.byteLength < 6) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const operation = view.getUint16(0, false);
  const length = view.getUint32(2, false);
  if (![20, 21, 22, 24].includes(operation) || length > MAXIMUM_BODY_BYTES
      || bytes.byteLength !== 6 + length) invalid();
  const body = bytes.slice(6);
  validateBody(operation as EnrollmentInnerOperation, direction, body);
  return { operation: operation as EnrollmentInnerOperation, body };
}

function decodeCanonical<T extends Message>(schema: DescMessage, bytes: Uint8Array): T {
  let value: T;
  try { value = fromBinary(schema, bytes) as T; } catch { invalid(); }
  if (!equal(bytes, canonicalProtoBytes(schema, value))) invalid();
  return value;
}

function validateBody(op: EnrollmentInnerOperation, direction: EnrollmentInnerDirection, body: Uint8Array): void {
  if (direction === "request" && op === 20) {
    const value = decodeCanonical<WorkerHarnessAuthenticationStartRequest>(WorkerHarnessAuthenticationStartRequestSchema, body);
    if (value.generation === 0n || value.harnessRef !== CODEX_HARNESS_REF
        || value.providerStateRef !== CODEX_PERSISTENT_PROVIDER_STATE_REF
        || value.modeRef !== CODEX_LOGIN_MODE || value.sealSha256.byteLength !== 32) invalid();
    return;
  }
  if (direction === "request" && op === 21) {
    const value = decodeCanonical<WorkerHarnessAuthenticationCancelRequest>(WorkerHarnessAuthenticationCancelRequestSchema, body);
    if (value.generation === 0n || (value.authenticationRef !== undefined && !validRef(value.authenticationRef))) invalid();
    return;
  }
  if (direction === "request" && op === 22) {
    const value = decodeCanonical<WorkerHarnessAccountProbeRequest>(WorkerHarnessAccountProbeRequestSchema, body);
    if (value.generation === 0n || value.harnessRef !== CODEX_HARNESS_REF
        || value.providerStateRef !== CODEX_PERSISTENT_PROVIDER_STATE_REF
        || value.sealSha256.byteLength !== 32) invalid();
    return;
  }
  if (direction === "request" && op === 24) {
    const value = decodeCanonical<WorkerHarnessAuthenticationStatusRequest>(WorkerHarnessAuthenticationStatusRequestSchema, body);
    if (value.generation === 0n || !validRef(value.authenticationRef)) invalid();
    return;
  }
  if (direction === "response" && op === 20) {
    const value = decodeCanonical<WorkerHarnessAuthenticationStartResponse>(WorkerHarnessAuthenticationStartResponseSchema, body);
    if (!validRef(value.authenticationRef) || value.expiresAt === undefined) invalid();
    if (value.state === WorkerHarnessAuthenticationStartState.WAITING_FOR_USER) {
      if (value.authorizationUrl === undefined || value.accountDisplayName !== undefined) invalid();
      try { if (canonicalCodexAuthorizationUrl(value.authorizationUrl) !== value.authorizationUrl) invalid(); } catch { invalid(); }
    } else if (value.state === WorkerHarnessAuthenticationStartState.ACCOUNT_ALREADY_PRESENT) {
      if (value.authorizationUrl !== undefined || !validDisplay(value.accountDisplayName)) invalid();
    } else invalid();
    return;
  }
  if (direction === "response" && op === 21) {
    const value = decodeCanonical<WorkerHarnessAuthenticationCancelResponse>(WorkerHarnessAuthenticationCancelResponseSchema, body);
    if (value.generation === 0n || !value.reaped
        || (value.authenticationRef !== undefined && !validRef(value.authenticationRef))) invalid();
    return;
  }
  if (direction === "response" && op === 22) {
    const value = decodeCanonical<WorkerHarnessAccountProbeResponse>(WorkerHarnessAccountProbeResponseSchema, body);
    if ((!value.accountPresent && (value.accountDisplayName !== undefined || value.models.length !== 0 || value.modelCatalogueErrorRef !== undefined))
        || !validDisplay(value.accountDisplayName) || !validProviderModelCatalogue({ models: value.models,
          ...(value.modelCatalogueErrorRef === undefined ? {} : { modelCatalogueErrorRef: value.modelCatalogueErrorRef }) } as ProviderModelCatalogue, "openai")) invalid();
    return;
  }
  if (direction === "response" && op === 24) {
    const value = decodeCanonical<WorkerHarnessAuthenticationStatusResponse>(WorkerHarnessAuthenticationStatusResponseSchema, body);
    if (value.generation === 0n || !validRef(value.authenticationRef)) invalid();
    const terminal = value.state >= WorkerHarnessAuthenticationStatusState.COMPLETED;
    if (terminal !== value.reaped) invalid();
    if (value.state === WorkerHarnessAuthenticationStatusState.COMPLETED) {
      if (!value.accountPresent || value.failureReasonRef !== undefined || !validDisplay(value.accountDisplayName)) invalid();
    } else if ([WorkerHarnessAuthenticationStatusState.CANCELLED, WorkerHarnessAuthenticationStatusState.EXPIRED].includes(value.state)) {
      if (value.accountPresent || value.accountDisplayName !== undefined || value.failureReasonRef !== undefined) invalid();
    } else if (value.state === WorkerHarnessAuthenticationStatusState.FAILED) {
      if (value.accountPresent || value.accountDisplayName !== undefined || ![
        "provider_login_failed", "account_not_authenticated", "provider_protocol_violation",
        "provider_process_exited", "provider_unavailable",
      ].includes(value.failureReasonRef ?? "")) invalid();
    } else if (![WorkerHarnessAuthenticationStatusState.STARTING,
      WorkerHarnessAuthenticationStatusState.WAITING_FOR_USER,
      WorkerHarnessAuthenticationStatusState.VERIFYING_ACCOUNT].includes(value.state)
      || value.accountPresent || value.accountDisplayName !== undefined || value.failureReasonRef !== undefined) invalid();
    return;
  }
  invalid();
}

function validRef(value: string): boolean {
  const size = new TextEncoder().encode(value).byteLength;
  return size > 0 && size <= MAXIMUM_AUTHENTICATION_REF_BYTES;
}
function validDisplay(value: string | undefined): boolean {
  return value === undefined || (new TextEncoder().encode(value).byteLength <= 256 && !/[\u0000-\u001f\u007f]/u.test(value));
}
function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((value, index) => value === b[index]);
}
function invalid(): never { throw new CodexEnrollmentEntrypointError(); }

export class CodexEnrollmentRuntime {
  readonly #session: CodexEnrollmentSession;
  #generation: bigint | undefined;
  #authenticationRef: string | undefined;
  terminal = false;

  constructor(transportFactory: () => EnrollmentTransport) {
    this.#session = new CodexEnrollmentSession({ transportFactory });
  }

  async exchange(frame: Uint8Array): Promise<Uint8Array> {
    const decoded = decodeEnrollmentInnerFrame(frame, "request");
    if (decoded.operation === 20) {
      if (this.#generation !== undefined) invalid();
      const request = decodeCanonical<WorkerHarnessAuthenticationStartRequest>(WorkerHarnessAuthenticationStartRequestSchema, decoded.body);
      this.#generation = request.generation;
      const snapshot = await this.#session.begin();
      this.#authenticationRef = snapshot.authenticationRef;
      const state = snapshot.state === "completed"
        ? WorkerHarnessAuthenticationStartState.ACCOUNT_ALREADY_PRESENT
        : WorkerHarnessAuthenticationStartState.WAITING_FOR_USER;
      return responseFrame(20, WorkerHarnessAuthenticationStartResponseSchema, create(
        WorkerHarnessAuthenticationStartResponseSchema, {
          authenticationRef: snapshot.authenticationRef,
          ...(snapshot.authorizationUrl === undefined ? {} : { authorizationUrl: snapshot.authorizationUrl }),
          expiresAt: timestamp(snapshot.expiresAt), state,
          ...(snapshot.accountDisplayName === undefined ? {} : { accountDisplayName: snapshot.accountDisplayName }),
        },
      ));
    }
    if (decoded.operation === 21) {
      const request = decodeCanonical<WorkerHarnessAuthenticationCancelRequest>(WorkerHarnessAuthenticationCancelRequestSchema, decoded.body);
      if (request.generation !== this.#generation) invalid();
      if (request.authenticationRef !== undefined) {
        if (request.authenticationRef !== this.#authenticationRef) invalid();
        await this.#session.cancel(request.authenticationRef);
      } else {
        await this.#session.shutdown();
      }
      this.terminal = true;
      return responseFrame(21, WorkerHarnessAuthenticationCancelResponseSchema, create(
        WorkerHarnessAuthenticationCancelResponseSchema, {
          generation: request.generation, reaped: true,
          ...(request.authenticationRef === undefined ? {} : { authenticationRef: request.authenticationRef }),
        },
      ));
    }
    if (decoded.operation === 24) {
      const request = decodeCanonical<WorkerHarnessAuthenticationStatusRequest>(WorkerHarnessAuthenticationStatusRequestSchema, decoded.body);
      if (request.generation !== this.#generation || request.authenticationRef !== this.#authenticationRef
          || request.acknowledgeTerminal) invalid();
      const snapshot = this.#session.snapshot();
      if (snapshot.state === "failed" && isProtocolFailure(snapshot.failureCode)) invalid();
      const state = statusState(snapshot.state);
      const isTerminal = ["completed", "cancelled", "expired", "failed"].includes(snapshot.state);
      this.terminal = isTerminal;
      return responseFrame(24, WorkerHarnessAuthenticationStatusResponseSchema, create(
        WorkerHarnessAuthenticationStatusResponseSchema, {
          generation: request.generation, authenticationRef: request.authenticationRef,
          state, reaped: isTerminal, accountPresent: snapshot.state === "completed",
          ...(snapshot.accountDisplayName === undefined ? {} : { accountDisplayName: snapshot.accountDisplayName }),
          ...(snapshot.state !== "failed" ? {} : { failureReasonRef: failureReason(snapshot.failureCode) }),
        },
      ));
    }
    invalid();
  }
}

export async function codexEnrollmentMain(): Promise<void> {
  const runtime = new CodexEnrollmentRuntime(productionTransport);
  const mainInput = new InnerFrameReader(0); const mainOutput = new InnerFrameWriter(1);
  const start = await mainInput.read();
  if (new DataView(start.buffer, start.byteOffset).getUint16(0, false) !== 20) invalid();
  await mainInput.expectEOF();
  await mainOutput.write(await runtime.exchange(start));
  mainInput.close(); await mainOutput.close();
  const controlInput = new InnerFrameReader(3); const controlOutput = new InnerFrameWriter(4);
  try {
    while (!runtime.terminal) await controlOutput.write(await runtime.exchange(await controlInput.read()));
  } finally { controlInput.close(); await controlOutput.close(); }
}

export async function codexAccountProbeMain(): Promise<void> {
  const input = new InnerFrameReader(0); const output = new InnerFrameWriter(1);
  let transport: EnrollmentTransport | undefined;
  try {
    const frame = await input.read();
    const decoded = decodeEnrollmentInnerFrame(frame, "request");
    if (decoded.operation !== 22) invalid();
    await input.expectEOF();
    transport = productionTransport();
    const account = decodeAccountRead(await transport.request("account/read", encodeAccountReadRequest()));
    const catalogue = account.account === null ? { models: [] } : await discoverCodexModels((method, params) => transport!.request(method, params));
    const reaped = await transport.shutdown(2_000);
    if (!reaped.reaped) invalid();
    await output.write(responseFrame(22, WorkerHarnessAccountProbeResponseSchema, create(
      WorkerHarnessAccountProbeResponseSchema, account.account === null ? {} : {
        accountPresent: true, accountDisplayName: displayAccountName(account.account),
        models: [...catalogue.models], ...("modelCatalogueErrorRef" in catalogue ? { modelCatalogueErrorRef: catalogue.modelCatalogueErrorRef } : {}),
      },
    )));
  } finally {
    if (transport !== undefined) await transport.shutdown(2_000).catch(() => undefined);
    input.close(); await output.close();
  }
}

function productionTransport(): EnrollmentTransport {
  const providerHome = process.env.SPACES_CODEX_PROVIDER_HOME;
  if (!providerHome?.startsWith("/") || process.env.SPACES_CODEX_PROVIDER_STATE_REF !== CODEX_PERSISTENT_PROVIDER_STATE_REF
      || process.env.SPACES_CODEX_EXECUTABLE !== undefined) invalid();
  return createCodexEnrollmentTransport(createInstalledCodexTransport({
    executablePath: INSTALLED_CODEX_PREFLIGHT_EXECUTABLE,
    providerHome, identity: readInstalledCodexSealFromEnvironment(),
  }).spawn());
}

function responseFrame<T extends Message>(op: EnrollmentInnerOperation, schema: DescMessage, value: T): Uint8Array {
  return encodeEnrollmentInnerFrame(op, canonicalProtoBytes(schema, value));
}
function timestamp(milliseconds: number) {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(milliseconds / 1000)), nanos: (milliseconds % 1000) * 1_000_000,
  });
}
function statusState(state: EnrollmentSnapshot["state"]): WorkerHarnessAuthenticationStatusState {
  return ({ starting: 1, waiting_for_user: 2, verifying_account: 3, completed: 4,
    cancelled: 5, expired: 6, failed: 7 } as const)[state];
}
function failureReason(code: string | undefined): string {
  if (code === "ENROLLMENT_PROVIDER_LOGIN_FAILED") return "provider_login_failed";
  if (code === "ENROLLMENT_ACCOUNT_NOT_AUTHENTICATED") return "account_not_authenticated";
  if (code === "ENROLLMENT_EOF") return "provider_process_exited";
  return "provider_unavailable";
}
function isProtocolFailure(code: string | undefined): boolean {
  return code?.includes("PROTOCOL") === true || code === "ENROLLMENT_WRONG_LOGIN_ID";
}

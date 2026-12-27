import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  WorkerHarnessAccountProbeRequestSchema,
  WorkerHarnessAuthenticationStartRequestSchema,
  type WorkerHarnessAccountProbeRequest,
  type WorkerHarnessAuthenticationStartRequest,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";

const MODE_REF = "auth.host_login";
const SEAL_BYTES = 32;
const MAX_GENERATION = 0xffff_ffff_ffff_ffffn;
const MAX_BODY_BYTES = 1024 * 1024;

export interface ClaudeCodeEnrollmentStartRequest {
  readonly generation: bigint;
  readonly sealSha256: Uint8Array;
}

/** Exactly the two admitted Claude account sources; the selector is never a free string. */
export const CLAUDE_CODE_ACCOUNT_PROBE_SOURCE_REFS = Object.freeze([
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
] as const);

export interface ClaudeCodeAccountProbeRequest {
  readonly generation: bigint;
  readonly sealSha256: Uint8Array;
  /** Absent means the managed account, preserving every existing caller's exact meaning. */
  readonly providerStateRef?: string;
}

function admittedSourceRef(value: string | undefined): string {
  const ref = value ?? CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
  if (!(CLAUDE_CODE_ACCOUNT_PROBE_SOURCE_REFS as readonly string[]).includes(ref)) fail();
  return ref;
}

function validGeneration(value: bigint): boolean {
  return value > 0n && value <= MAX_GENERATION;
}

function validSeal(value: Uint8Array): boolean {
  return value.byteLength === SEAL_BYTES;
}

function fail(): never {
  throw new NativeHostBridgeError("invalid");
}

function requireCanonical(encoded: Uint8Array, body: Uint8Array): void {
  if (!Buffer.from(encoded).equals(Buffer.from(body))) fail();
}

function boundedBody(body: Uint8Array): void {
  if (body.byteLength > MAX_BODY_BYTES) fail();
}

export function encodeClaudeCodeEnrollmentStartRequestBody(
  request: ClaudeCodeEnrollmentStartRequest,
): Uint8Array {
  if (!validGeneration(request.generation) || !validSeal(request.sealSha256)) fail();
  return toBinary(WorkerHarnessAuthenticationStartRequestSchema, create(
    WorkerHarnessAuthenticationStartRequestSchema,
    {
      generation: request.generation,
      harnessRef: CLAUDE_CODE_HARNESS_REF,
      providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
      modeRef: MODE_REF,
      sealSha256: request.sealSha256,
    },
  ), { writeUnknownFields: false });
}

export function decodeClaudeCodeEnrollmentStartRequestBody(
  body: Uint8Array,
): ClaudeCodeEnrollmentStartRequest {
  boundedBody(body);
  let value: WorkerHarnessAuthenticationStartRequest;
  try {
    value = fromBinary(WorkerHarnessAuthenticationStartRequestSchema, body, { readUnknownFields: false });
  } catch { fail(); }
  requireCanonical(toBinary(WorkerHarnessAuthenticationStartRequestSchema, value, { writeUnknownFields: false }), body);
  if (value.harnessRef !== CLAUDE_CODE_HARNESS_REF ||
      value.providerStateRef !== CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF ||
      value.modeRef !== MODE_REF || !validGeneration(value.generation) || !validSeal(value.sealSha256)) fail();
  return { generation: value.generation, sealSha256: value.sealSha256 };
}

export function encodeClaudeCodeAccountProbeRequestBody(
  request: ClaudeCodeAccountProbeRequest,
): Uint8Array {
  if (!validGeneration(request.generation) || !validSeal(request.sealSha256)) fail();
  return toBinary(WorkerHarnessAccountProbeRequestSchema, create(
    WorkerHarnessAccountProbeRequestSchema,
    {
      generation: request.generation,
      harnessRef: CLAUDE_CODE_HARNESS_REF,
      providerStateRef: admittedSourceRef(request.providerStateRef),
      sealSha256: request.sealSha256,
    },
  ), { writeUnknownFields: false });
}

export function decodeClaudeCodeAccountProbeRequestBody(
  body: Uint8Array,
): ClaudeCodeAccountProbeRequest {
  boundedBody(body);
  let value: WorkerHarnessAccountProbeRequest;
  try {
    value = fromBinary(WorkerHarnessAccountProbeRequestSchema, body, { readUnknownFields: false });
  } catch { fail(); }
  requireCanonical(toBinary(WorkerHarnessAccountProbeRequestSchema, value, { writeUnknownFields: false }), body);
  if (value.harnessRef !== CLAUDE_CODE_HARNESS_REF ||
      !validGeneration(value.generation) || !validSeal(value.sealSha256)) fail();
  // The wire selector is returned exactly as it arrived, after closed-set admission. An absent or
  // unrecognized selector is refused rather than defaulted to either account.
  if (value.providerStateRef !== admittedSourceRef(value.providerStateRef)) fail();
  return {
    generation: value.generation, sealSha256: value.sealSha256,
    providerStateRef: value.providerStateRef,
  };
}

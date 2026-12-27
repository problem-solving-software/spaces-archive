import { claudeCodeEnrollmentContext } from "./claude-code-enrollment-context.ts";
import { create, fromBinary } from "@bufbuild/protobuf";
import { createReadStream } from "node:fs";
import {
  WorkerHarnessAccountProbeRequestSchema,
  WorkerHarnessAccountProbeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { probeClaudeCodeAccount } from "./claude-code-account-probe.ts";
import type { ClaudeCodeAccountProbePurpose } from "./claude-code-local-account-selector.ts";
import type { ClaudeCodeAccountProbeSpawnOptions } from "./verified-claude-code-account-probe.ts";

const MAXIMUM_BODY_BYTES = 1_048_576;
const OPERATION = 29;
const unavailable = (): never => { throw new ClaudeCodeAccountProbeEntrypointError(); };

export class ClaudeCodeAccountProbeEntrypointError extends Error {
  constructor() { super("CLAUDE_ACCOUNT_PROBE_FRAME_INVALID"); }
}

export type ClaudeAccountProbe = (options: ClaudeCodeAccountProbeSpawnOptions) => Promise<{ readonly accountPresent: boolean }>;

export function encodeClaudeCodeAccountProbeFrame(body: Uint8Array): Uint8Array {
  if (body.byteLength > MAXIMUM_BODY_BYTES) unavailable();
  const frame = new Uint8Array(6 + body.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint16(0, OPERATION, false); view.setUint32(2, body.byteLength, false); frame.set(body, 6);
  return frame;
}

export function decodeClaudeCodeAccountProbeFrame(frame: Uint8Array): Uint8Array {
  if (frame.byteLength < 6) unavailable();
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (view.getUint16(0, false) !== OPERATION || view.getUint32(2, false) > MAXIMUM_BODY_BYTES ||
      frame.byteLength !== 6 + view.getUint32(2, false)) unavailable();
  return frame.slice(6);
}

export async function runClaudeCodeAccountProbeFrame(
  frame: Uint8Array,
  options: {
    readonly environment?: Record<string, string | undefined>;
    readonly probe?: ClaudeAccountProbe;
    /** The single account source this lane may serve. Defaults to the managed account. */
    readonly admittedPurposes?: readonly ClaudeCodeAccountProbePurpose[];
  } = {},
): Promise<Uint8Array> {
  const body = decodeClaudeCodeAccountProbeFrame(frame);
  let request: { generation: bigint; harnessRef: string; providerStateRef: string; sealSha256: Uint8Array } | undefined;
  try {
    const value = fromBinary(WorkerHarnessAccountProbeRequestSchema, body);
    const canonical = canonicalProtoBytes(WorkerHarnessAccountProbeRequestSchema, value);
    if (body.byteLength !== canonical.byteLength || !body.every((byte, index) => byte === canonical[index])) unavailable();
    request = value;
  } catch { unavailable(); }
  // Each lane serves exactly one account source. The selector the request named must match the
  // lane it arrived on; an unrecognized or cross-lane selector reaches no account at all.
  const context = (() => {
    try {
      return claudeCodeEnrollmentContext(
        request ?? unavailable(), options.environment, options.admittedPurposes ?? ["managed"]);
    } catch { return unavailable(); }
  })();
  const account = await (async () => {
    try { return await (options.probe ?? probeClaudeCodeAccount)(context); }
    catch { return unavailable(); }
  })();
  const response = create(WorkerHarnessAccountProbeResponseSchema,
    account.accountPresent ? { accountPresent: true } : {});
  return encodeClaudeCodeAccountProbeFrame(canonicalProtoBytes(WorkerHarnessAccountProbeResponseSchema, response));
}

/** Production closed-lane entrypoint. The native supervisor owns the outer generation/reap. */
export async function claudeCodeAccountProbeMain(
  admittedPurposes: readonly ClaudeCodeAccountProbePurpose[] = ["managed"],
): Promise<void> {
  const input = createReadStream("", { fd: 0, autoClose: false });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of input) {
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      size += bytes.byteLength;
      if (size > MAXIMUM_BODY_BYTES + 6) unavailable();
      chunks.push(Uint8Array.from(bytes));
    }
  } finally { input.destroy(); }
  const frame = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { frame.set(chunk, offset); offset += chunk.byteLength; }
  const response = await runClaudeCodeAccountProbeFrame(frame, { admittedPurposes });
  await new Promise<void>((resolve, reject) => process.stdout.write(response, error => error === undefined ? resolve() : reject(error)));
}

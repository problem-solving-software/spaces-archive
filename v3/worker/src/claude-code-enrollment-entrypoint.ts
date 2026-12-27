import { create, fromBinary, type DescMessage, type Message } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  WorkerHarnessAuthenticationStartRequestSchema, WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationCancelRequestSchema, WorkerHarnessAuthenticationCancelResponseSchema,
  WorkerHarnessAuthenticationStatusRequestSchema, WorkerHarnessAuthenticationStatusResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { claudeCodeEnrollmentContext } from "./claude-code-enrollment-context.ts";
import { ClaudeCodeEnrollmentSession } from "./claude-code-enrollment-session.ts";
import { spawnClaudeCodeLogin } from "./verified-claude-code-login.ts";
import { probeClaudeCodeAccount } from "./claude-code-account-probe.ts";
import { decodeEnrollmentInnerFrame } from "./codex-enrollment-entrypoint.ts";
import { InnerFrameReader, InnerFrameWriter } from "./enrollment-inner-io.ts";
const invalid = (): never => { throw new Error("CLAUDE_ENROLLMENT_FRAME_INVALID"); };

export function claudeEnrollmentFrame(operation: 28 | 21 | 24, body: Uint8Array): Uint8Array {
  if (body.byteLength > 1_048_576) invalid();
  const frame = new Uint8Array(6 + body.byteLength); const view = new DataView(frame.buffer);
  view.setUint16(0, operation, false); view.setUint32(2, body.byteLength, false); frame.set(body, 6);
  return frame;
}
function canonical<T extends DescMessage>(schema: T, body: Uint8Array) {
  const value = fromBinary(schema, body);
  const encoded = canonicalProtoBytes(schema, value);
  if (encoded.byteLength !== body.byteLength || !encoded.every((v, i) => v === body[i])) invalid();
  return value;
}
function response<T extends Message>(op: 28 | 21 | 24, schema: DescMessage, value: T) {
  return claudeEnrollmentFrame(op, canonicalProtoBytes(schema, value));
}

/** Closed Worker lane. Public admission and terminal acknowledgement remain native-owned. */
export class ClaudeCodeEnrollmentRuntime {
  #session: ClaudeCodeEnrollmentSession | undefined;
  #generation: bigint | undefined;
  terminal = false;
  constructor(private readonly options: {
    readonly environment?: Record<string, string | undefined>;
    readonly createSession?: (context: ReturnType<typeof claudeCodeEnrollmentContext>) => ClaudeCodeEnrollmentSession;
  } = {}) {}

  async exchange(frame: Uint8Array): Promise<Uint8Array> {
    if (frame.byteLength < 6 || this.terminal) invalid();
    const header = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const op = header.getUint16(0, false); const size = header.getUint32(2, false);
    if (size > 1_048_576 || frame.byteLength !== 6 + size) invalid();
    const body = frame.slice(6);
    if (op === 28) {
      if (this.#session) invalid();
      const request = canonical(WorkerHarnessAuthenticationStartRequestSchema, body);
      if (request.modeRef !== "auth.host_login") invalid();
      const context = claudeCodeEnrollmentContext(request, this.options.environment);
      this.#generation = request.generation;
      this.#session = this.options.createSession?.(context) ?? new ClaudeCodeEnrollmentSession({
        spawn: () => spawnClaudeCodeLogin(context),
        probe: signal => probeClaudeCodeAccount({ ...context, signal }),
      });
      const snapshot = await this.#session.begin();
      if (snapshot.state !== "completed" && snapshot.state !== "waiting_for_user") invalid();
      return response(28, WorkerHarnessAuthenticationStartResponseSchema, create(
        WorkerHarnessAuthenticationStartResponseSchema, {
          authenticationRef: snapshot.authenticationRef, state: snapshot.state === "completed" ? 2 : 1,
          expiresAt: create(TimestampSchema, { seconds: BigInt(Math.floor(snapshot.expiresAt / 1000)),
            nanos: (snapshot.expiresAt % 1000) * 1_000_000 }),
          ...(snapshot.authorizationUrl === undefined ? {} : { authorizationUrl: snapshot.authorizationUrl }),
        }));
    }
    if (!this.#session || (op !== 21 && op !== 24)) invalid();
    // Control frames are already provider-neutral and retain the same canonical contract.
    decodeEnrollmentInnerFrame(frame, "request");
    const session = this.#session!;
    if (op === 21) {
      const request = canonical(WorkerHarnessAuthenticationCancelRequestSchema, body);
      if (request.generation !== this.#generation) invalid();
      if (request.authenticationRef !== undefined) await session.cancel(request.authenticationRef);
      else await session.shutdown();
      this.terminal = true;
      return response(21, WorkerHarnessAuthenticationCancelResponseSchema, create(
        WorkerHarnessAuthenticationCancelResponseSchema, { generation: request.generation, reaped: true,
          ...(request.authenticationRef === undefined ? {} : { authenticationRef: request.authenticationRef }) }));
    }
    const request = canonical(WorkerHarnessAuthenticationStatusRequestSchema, body);
    if (request.generation !== this.#generation || request.acknowledgeTerminal ||
        request.authenticationRef !== session.snapshot().authenticationRef) invalid();
    const snapshot = session.snapshot();
    const state = ({ starting: 1, waiting_for_user: 2, verifying_account: 3, completed: 4,
      cancelled: 5, expired: 6, failed: 7 } as const)[snapshot.state];
    this.terminal = state >= 4;
    return response(24, WorkerHarnessAuthenticationStatusResponseSchema, create(
      WorkerHarnessAuthenticationStatusResponseSchema, {
        generation: request.generation, authenticationRef: snapshot.authenticationRef,
        state, reaped: this.terminal, accountPresent: state === 4,
        ...(snapshot.failureCode === undefined ? {} : { failureReasonRef: snapshot.failureCode }),
      }));
  }
  async shutdown(): Promise<void> { await this.#session?.shutdown(); }
}

export async function claudeCodeEnrollmentMain(): Promise<void> {
  const runtime = new ClaudeCodeEnrollmentRuntime();
  const input = new InnerFrameReader(0); const output = new InnerFrameWriter(1);
  let controlInput: InnerFrameReader | undefined, controlOutput: InnerFrameWriter | undefined;
  try {
    const start = await input.read();
    if (new DataView(start.buffer, start.byteOffset).getUint16(0, false) !== 28) invalid();
    await input.expectEOF();
    await output.write(await runtime.exchange(start)); input.close(); await output.close();
    controlInput = new InnerFrameReader(3); controlOutput = new InnerFrameWriter(4);
    while (!runtime.terminal) await controlOutput.write(await runtime.exchange(await controlInput.read()));
  } finally {
    await runtime.shutdown();
    input.close(); await output.close(); controlInput?.close(); await controlOutput?.close();
  }
}

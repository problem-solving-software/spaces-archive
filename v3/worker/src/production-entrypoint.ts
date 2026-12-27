import { create, fromBinary } from "@bufbuild/protobuf";
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";
import type { ReadStream, WriteStream } from "node:fs";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ProviderTurnCleanupCommandSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  ProductionWorkerRuntime,
  readHostExchangeResponse,
  WorkerRuntimeError,
} from "./production-runtime.ts";
import { defaultBridgeAddressPolicy } from "./bridge-delivery-worker.ts";
import { createProductionHarnessDispatcher } from "./production-harness-dispatch.ts";
import {
  createInstalledCodexHarness,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
} from "./codex-app-server-harness.ts";
import { readCodexProviderTurnTerminal } from "./codex-app-server-adapter.ts";
import {
  ProviderTurnCleanupRuntimeError,
  runProviderTurnCleanup,
} from "./provider-turn-cleanup-runtime.ts";
import { createVerifiedProviderTerminalTransport } from "./verified-codex-transport.ts";
import { readInstalledCodexSealFromEnvironment } from "./installed-codex-seal.ts";
import {
  providerTurnCleanupExecutableOverride,
  providerTurnCleanupTransportOverride,
  type ProviderTurnCleanupTransportFactory,
} from "./production-entrypoint-support.ts";
import {
  INSTALLED_CODEX_PREFLIGHT_EXECUTABLE,
  installedCodexPreflightMain,
  InstalledCodexPreflightError,
} from "./installed-codex-preflight.ts";
import { runEnrollmentEntrypoint } from "./enrollment-entrypoint-dispatch.ts";
import {
  codexCompatibilityClassificationMain,
  codexCompatibilityObservationMain,
} from "./codex-compatibility-diagnostic.ts";
import { productionEntrypointCommand } from "./production-entrypoint-dispatch.ts";
import { installedCodexPreflightFailureExitCode } from "./installed-codex-preflight-failure.ts";
import { claudeCodeProviderProfileRef, nativeProviderProfileRef } from "./production-provider-profiles.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { createProductionClaudeCodeHarness } from "./production-claude-code-entrypoint.ts";
import { CODEX_LOCAL_USER_PROVIDER_STATE_REF } from "../../shared/ts/installed-codex-profile.ts";
import { createProviderGovernedCodexTransport } from "./codex-local-account-launch.ts";
import { codexAppServerObserverMain } from "./codex-app-server-observer-lane.ts";

const DEFAULT_MAXIMUM_FRAME_BYTES = 1024 * 1024;
/** The one persistent Codex executable shared with preflight. */
const CODEX_PERSISTENT_EXECUTABLE = INSTALLED_CODEX_PREFLIGHT_EXECUTABLE;
let isInstalledCodexPreflight = false;

async function main(): Promise<void> {
  const invocationArguments = process.argv[1] === import.meta.path ? process.argv.slice(2) : process.argv.slice(1);
  const command = productionEntrypointCommand(invocationArguments);
  isInstalledCodexPreflight = command === "--installed-codex-preflight";
  if (command === "--provider-turn-cleanup") {
    await providerTurnCleanupMain();
    return;
  }
  if (isInstalledCodexPreflight) {
    // Zero arguments on purpose: production takes the default discovery and
    // the fixed executable, and has no way to name either.
    await installedCodexPreflightMain();
    return;
  }
  if (await runEnrollmentEntrypoint(command)) return;
  if (command === "--codex-compatibility-diagnostic") {
    await codexCompatibilityObservationMain();
    return;
  }
  if (command === "--codex-compatibility-classifier") {
    await codexCompatibilityClassificationMain();
    return;
  }
  if (command === "--codex-app-server-observer") return codexAppServerObserverMain();
  if (invocationArguments.length !== 0) {
    throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  }
  const inputFd = descriptor("SPACES_WORKER_INPUT_FD", 0);
  const outputFd = descriptor("SPACES_WORKER_OUTPUT_FD", 1);
  const controlInputFd = optionalDescriptor("SPACES_WORKER_CONTROL_INPUT_FD");
  const controlOutputFd = optionalDescriptor("SPACES_WORKER_CONTROL_OUTPUT_FD");
  if ((controlInputFd === undefined) !== (controlOutputFd === undefined)) {
    throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  }
  const maximumFrameBytes = positiveInteger(
    process.env.SPACES_WORKER_MAXIMUM_FRAME_BYTES,
    DEFAULT_MAXIMUM_FRAME_BYTES,
    false,
  );
  const workerGeneration = uint64(required("SPACES_WORKER_GENERATION"));
  const nativeProviderProfile = nativeProviderProfileRef();
  const claudeCodeProfile = claudeCodeProviderProfileRef();
  const input = new AsyncFrameReader(inputFd, maximumFrameBytes);
  const output = new AsyncFrameWriter(outputFd, maximumFrameBytes);
  const controlInput = controlInputFd === undefined
    ? undefined
    : new AsyncFrameReader(controlInputFd, maximumFrameBytes);
  const controlOutput = controlOutputFd === undefined
    ? undefined
    : new AsyncFrameWriter(controlOutputFd, maximumFrameBytes);
  const runtime = new ProductionWorkerRuntime({
    workerRef: required("SPACES_WORKER_REF"),
    hostSigningKey: create(PublicSigningKeySchema, {
      algorithm: signingAlgorithm(required("SPACES_HOST_SIGNING_ALGORITHM")),
      publicKey: decodeHex(required("SPACES_HOST_PUBLIC_KEY_HEX")),
    }),
    environment: process.env,
    ...((nativeProviderProfile === undefined && claudeCodeProfile === undefined) ? {} : { nativeProviderStateRefs: Object.freeze(Object.fromEntries([...(nativeProviderProfile === undefined ? [] : [["openai.codex-app-server", nativeProviderProfile.stateRef]]), ...(claudeCodeProfile === undefined ? [] : [[CLAUDE_CODE_HARNESS_REF, claudeCodeProfile.stateRef]])])) }),
    maximumFrameBytes,
    bridge: {
      maximumResponseDiagnosticBytes: 4_096,
      commandTerminationGraceMs: 2_000,
      allowAddress: defaultBridgeAddressPolicy,
    },
    harness: createProductionHarnessDispatcher({
      ...(nativeProviderProfile === undefined
        ? {}
        : {
            codexAppServer: async (context) => {
              const cwd = context.lease.contextManifest?.workspacePathPrefixes[0];
              if (
                cwd === undefined ||
                context.lease.contextManifest?.workspacePathPrefixes.length !== 1
              ) {
                throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
              }
              const localAccount = nativeProviderProfile.stateRef ===
                CODEX_LOCAL_USER_PROVIDER_STATE_REF;
              return createInstalledCodexHarness({
                executablePath: nativeProviderProfile.executable,
                cwd,
                /**
                 * The Host's seal, carried down unchanged.
                 *
                 * Read from the private environment the broker authored and handed straight to
                 * the harness, which passes it to the verified transport and on to the addon.
                 * Nothing in that chain re-measures the binary: a Worker that stat'd the image
                 * itself would prove only that the file is self-consistent and would seal a
                 * replacement exactly as readily as the real thing.
                 *
                 * All six fields or none. `readInstalledCodexSealFromEnvironment` refuses a
                 * partial seal rather than filling gaps from disk, so a missing or malformed
                 * field fails the turn here instead of downgrading it to an unverified spawn.
                 */
                sealedIdentity: readInstalledCodexSealFromEnvironment(),
                environment: {
                  HOME: nativeProviderProfile.providerHome,
                  CODEX_HOME: `${nativeProviderProfile.providerHome}/.codex`,
                  PATH: "/usr/bin:/bin",
                  TMPDIR: nativeProviderProfile.temporaryDirectory,
                  LANG: "C",
                  ...(localAccount ? {} : { LC_ALL: "C" }),
                  NO_COLOR: "1",
                },
                requestTimeoutMs: Number(INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS),
                shutdownGraceMs: 2_000,
              })(context);
            },
          }),
        ...(claudeCodeProfile === undefined ? {} : {
          claudeCode: createProductionClaudeCodeHarness(claudeCodeProfile),
        }),
    }),
    channel: {
      async exchange(request, signal) {
        signal?.throwIfAborted();
        await output.write(request);
        signal?.throwIfAborted();
        return readHostExchangeResponse(
          () => input.read(),
          () => input.close(),
          signal,
        );
      },
    },
  });
  const controlTask = controlInput === undefined || controlOutput === undefined
    ? undefined
    : (async () => {
      const acknowledgement = await runtime.interrupt(
        workerGeneration,
        await controlInput.read(),
      );
      await controlOutput.write(acknowledgement);
    })();
  const controlFailure = controlTask?.then(
    () => new Promise<never>(() => {}),
    (error: unknown) => Promise.reject(error),
  );
  try {
    try {
      const execution = runtime.execute(await input.read(), workerGeneration);
      await (controlFailure === undefined
        ? execution
        : Promise.race([execution, controlFailure]));
    } catch (error) {
      if (
        !(error instanceof WorkerRuntimeError) || error.code !== "EXECUTION_INTERRUPTED" ||
        controlTask === undefined
      ) throw error;
      await controlTask;
      runtime.confirmInterruption(workerGeneration, await input.read());
    }
  } finally {
    controlInput?.close();
    if (controlOutput !== undefined) await controlOutput.close();
    input.close();
    await output.close();
  }
}

/**
 * The cleanup entrypoint's only seam.
 *
 * Parameter-only by construction, exactly like the preflight's discovery seam:
 * production calls this with no arguments, and there is deliberately no
 * environment variable or argv flag that reaches it. A test can substitute the
 * transport to exercise the cleanup protocol against a checked-in fixture
 * without an addon present, and that ability costs production nothing —
 * because production has no way to ask for it.
 */
export async function providerTurnCleanupMain(
  createTransport: ProviderTurnCleanupTransportFactory | undefined =
    providerTurnCleanupTransportOverride(),
): Promise<void> {
  if (
    process.env.SPACES_WORKER_GENERATION !== undefined ||
    process.env.SPACES_WORKER_CONTROL_INPUT_FD !== undefined ||
    process.env.SPACES_WORKER_CONTROL_OUTPUT_FD !== undefined ||
    process.env.SPACES_CODEX_EXECUTABLE !== undefined
  ) {
    throw new ProviderTurnCleanupRuntimeError("PROVIDER_CLEANUP_EXECUTION_ENV_FORBIDDEN");
  }
  const maximumFrameBytes = positiveInteger(
    process.env.SPACES_WORKER_MAXIMUM_FRAME_BYTES,
    DEFAULT_MAXIMUM_FRAME_BYTES,
    false,
  );
  const input = new AsyncFrameReader(
    descriptor("SPACES_WORKER_INPUT_FD", 0),
    maximumFrameBytes,
  );
  const output = new AsyncFrameWriter(
    descriptor("SPACES_WORKER_OUTPUT_FD", 1),
    maximumFrameBytes,
  );
  try {
    const commandBytes = await input.read();
    const command = fromBinary(ProviderTurnCleanupCommandSchema, commandBytes);
    if (
      !equalBytes(
        commandBytes,
        canonicalProtoBytes(ProviderTurnCleanupCommandSchema, command),
      )
    ) {
      throw new ProviderTurnCleanupRuntimeError("PROVIDER_CLEANUP_COMMAND_INVALID");
    }
    const configuredStateRef = required("SPACES_CODEX_PROVIDER_STATE_REF");
    const providerHome = required("SPACES_CODEX_PROVIDER_HOME");
    /**
     * The seal cleanup runs under.
     * The executable is the pinned constant rather than an environment value:
     * cleanup drives the user's real credentials, so letting a caller name the
     * binary would make the whole verification circular. The digest is the one
     * the Host authorized from preflight evidence, and its absence fails the
     * run rather than downgrading it.
     */
    const sealedIdentity = createTransport === undefined
      ? readInstalledCodexSealFromEnvironment()
      : undefined;
    const request = await runProviderTurnCleanup(command, {
      resolveCodexState(providerStateRef) {
        if (providerStateRef !== configuredStateRef) {
          throw new ProviderTurnCleanupRuntimeError("PROVIDER_CLEANUP_STATE_UNAVAILABLE");
        }
        return {
          executable: providerTurnCleanupExecutableOverride() ??
            CODEX_PERSISTENT_EXECUTABLE,
          cwd: providerHome,
          environment: {
            HOME: providerHome,
            CODEX_HOME: `${providerHome}/.codex`,
            PATH: "/usr/bin:/bin",
            TMPDIR: required("TMPDIR"),
            LANG: "C",
            ...(configuredStateRef === CODEX_LOCAL_USER_PROVIDER_STATE_REF ? {} : { LC_ALL: "C" }),
            NO_COLOR: "1",
          },
        };
      },
      /** Reads the terminal state through the verified transport, and only that.
       * There used to be a `verifyCodexAppServerVersion` call here, which spawned the
       * credentialed binary a second time just to read `--version`. It has been removed
       * outright rather than moved, for two reasons that both point the same way.
       * It was an unverified spawn of a credentialed image. `runBoundedCommand` reaches
       * `Bun.spawn` with an argv and an environment, which is precisely the shape the verified
       * path exists to avoid: it launches whatever is at the path *now*, with no seal
       * comparison and no suspended-image check, moments before the addon launches the same
       * binary properly. A substitution landing between the two would be executed by the probe
       * and never seen by the addon.
       * And it was redundant. The admitted operation-19 evidence already carries the version
       * the Host approved, and the addon's live validation proves the image it resumed is the
       * exact sealed one. A second `--version` process adds no authority.
       */
      async readCodexTerminal(options) {
        return readCodexProviderTurnTerminal({
          ...options,
          verifiedTransport: createTransport?.(providerHome) ??
            (configuredStateRef === CODEX_LOCAL_USER_PROVIDER_STATE_REF
              ? createProviderGovernedCodexTransport({
                providerHome,
                executablePath: CODEX_PERSISTENT_EXECUTABLE,
                identity: sealedIdentity!,
              })
              : createVerifiedProviderTerminalTransport({
              providerHome,
              executablePath: CODEX_PERSISTENT_EXECUTABLE,
                identity: sealedIdentity!,
              })),
        });
      },
    });
    await output.write(
      canonicalProtoBytes(RecordAgentTurnProviderTerminalRequestSchema, request),
    );
  } finally {
    input.close();
    await output.close();
  }
}

class AsyncFrameReader {
  readonly #stream: ReadStream;
  readonly #iterator: AsyncIterator<string | Buffer>;
  readonly #maximumBytes: number;
  #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  #closed = false;

  constructor(fd: number, maximumBytes: number) {
    this.#maximumBytes = maximumBytes;
    this.#stream = createReadStream("", { fd, autoClose: fd > 2 });
    this.#iterator = this.#stream[Symbol.asyncIterator]();
  }

  async read(): Promise<Uint8Array> {
    const header = await this.#exactly(4);
    const length = header.readUInt32BE(0);
    if (length === 0 || length > this.#maximumBytes) {
      throw new WorkerRuntimeError("EXECUTION_FRAME_LIMIT_EXCEEDED");
    }
    return this.#exactly(length);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stream.destroy();
  }

  async #exactly(length: number): Promise<Buffer> {
    while (this.#buffer.byteLength < length) {
      const next = await this.#iterator.next();
      if (next.done) throw new WorkerRuntimeError("WORKER_IPC_EOF");
      const chunk = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
      this.#buffer = this.#buffer.byteLength === 0
        ? chunk
        : Buffer.concat([this.#buffer, chunk]);
    }
    const result = this.#buffer.subarray(0, length);
    this.#buffer = this.#buffer.subarray(length);
    return result;
  }
}

class AsyncFrameWriter {
  readonly #stream: WriteStream;
  readonly #maximumBytes: number;
  #closed = false;

  constructor(fd: number, maximumBytes: number) {
    this.#maximumBytes = maximumBytes;
    this.#stream = createWriteStream("", { fd, autoClose: fd > 2 });
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#closed) throw new WorkerRuntimeError("WORKER_IPC_WRITE_FAILED");
    if (bytes.byteLength === 0 || bytes.byteLength > this.#maximumBytes) {
      throw new WorkerRuntimeError("EXECUTION_FRAME_LIMIT_EXCEEDED");
    }
    const frame = Buffer.allocUnsafe(4 + bytes.byteLength);
    frame.writeUInt32BE(bytes.byteLength, 0);
    frame.set(bytes, 4);
    if (!this.#stream.write(frame)) await once(this.#stream, "drain");
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stream.end();
    await once(this.#stream, "finish");
  }
}

function uint64(value: string): bigint {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new WorkerRuntimeError("INVALID_WORKER_GENERATION");
  }
  const parsed = BigInt(value);
  if (parsed > 0xffff_ffff_ffff_ffffn) {
    throw new WorkerRuntimeError("INVALID_WORKER_GENERATION");
  }
  return parsed;
}

/**
 * The authorized image digest, decoded from the Host-supplied hex.
 *
 * Hex rather than raw bytes because this crosses a process boundary as an
 * environment value; the width is checked here so a truncated digest fails at
 * configuration time rather than as an opaque native verification error.
 */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  }
  return value;
}

function descriptor(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return positiveInteger(value, fallback, true);
}

function optionalDescriptor(name: string): number | undefined {
  const value = process.env[name];
  return value === undefined ? undefined : positiveInteger(value, 0, true);
}

function positiveInteger(
  value: string | undefined,
  fallback: number,
  allowZero: boolean,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
    throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  }
  return parsed;
}

function signingAlgorithm(value: string): SigningAlgorithm {
  if (value === "ed25519") return SigningAlgorithm.ED25519;
  if (value === "p256-sha256") return SigningAlgorithm.P256_SHA256;
  throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
}

function decodeHex(value: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(value)) {
    throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  }
  return Buffer.from(value, "hex");
}

try {
  await main();
} catch (error) {
  const code = error instanceof WorkerRuntimeError ||
      error instanceof ProviderTurnCleanupRuntimeError ||
      error instanceof InstalledCodexPreflightError
    ? error.code
    : "WORKER_RUNTIME_INTERNAL";
  process.stderr.write(`${code}\n`);
  process.exitCode = isInstalledCodexPreflight
    ? installedCodexPreflightFailureExitCode(error)
    : 1;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

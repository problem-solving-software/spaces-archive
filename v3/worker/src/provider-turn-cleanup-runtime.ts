import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  AgentProviderSessionPersistence,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  RecordAgentTurnProviderTerminalRequestSchema,
  type ProviderTurnCleanupCommand,
  type RecordAgentTurnProviderTerminalRequest,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
  CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
  decodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import {
  CodexAppServerError,
  readCodexProviderTurnTerminal,
  type CodexProviderTerminalReadOptions,
} from "./codex-app-server-adapter.ts";

const CODEX_HARNESS_REF = "openai.codex-app-server";
const CODEX_PROVIDER_REF = "openai";
const MAXIMUM_IDEMPOTENCY_KEY_BYTES = 1024;

export class ProviderTurnCleanupRuntimeError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "ProviderTurnCleanupRuntimeError";
  }
}

export interface ProviderTurnCleanupRuntimeOptions {
  readonly now?: () => Date;
  readonly resolveCodexState: (
    providerStateRef: string,
  ) => Omit<CodexProviderTerminalReadOptions, "providerSessionRef" | "providerTurnRef">;
  readonly readCodexTerminal?: typeof readCodexProviderTurnTerminal;
}

/**
 * Runs one provider cleanup read without constructing an execution runtime or
 * touching the Worker lease exchange.
 */
export async function runProviderTurnCleanup(
  command: ProviderTurnCleanupCommand,
  options: ProviderTurnCleanupRuntimeOptions,
): Promise<RecordAgentTurnProviderTerminalRequest> {
  const binding = command.binding;
  if (
    binding === undefined ||
    binding.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
    binding.providerStateRef === undefined ||
    binding.providerStateRef.length === 0 ||
    binding.establishingExecutionLeaseUid !== command.predecessorExecutionLeaseUid ||
    command.harnessRef !== CODEX_HARNESS_REF ||
    command.providerRef !== CODEX_PROVIDER_REF ||
    command.idempotencyKey.length === 0 ||
    new TextEncoder().encode(command.idempotencyKey).byteLength >
      MAXIMUM_IDEMPOTENCY_KEY_BYTES
  ) {
    throw new ProviderTurnCleanupRuntimeError("PROVIDER_CLEANUP_COMMAND_INVALID");
  }
  const bindingSha256 = createHash("sha256")
    .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
    .digest();
  if (
    command.providerTurnBindingSha256.byteLength !== 32 ||
    !bytesEqual(command.providerTurnBindingSha256, bindingSha256)
  ) {
    throw new ProviderTurnCleanupRuntimeError("PROVIDER_CLEANUP_BINDING_MISMATCH");
  }

  const read = options.readCodexTerminal ?? readCodexProviderTurnTerminal;
  let result;
  try {
    result = await read({
      ...options.resolveCodexState(binding.providerStateRef),
      providerSessionRef: binding.providerSessionRef,
      providerTurnRef: binding.providerTurnRef,
    });
  } catch (error) {
    if (error instanceof ProviderTurnCleanupRuntimeError) throw error;
    if (error instanceof CodexAppServerError) {
      throw new ProviderTurnCleanupRuntimeError(error.code, { cause: error });
    }
    throw new ProviderTurnCleanupRuntimeError(
      "PROVIDER_CLEANUP_TERMINAL_UNAVAILABLE",
      { cause: error },
    );
  }
  const evidence = decodeCodexProviderTerminalEvidence(result.evidence);
  const outcome = evidence.turnStatus === "completed"
    ? AgentTurnProviderTerminalOutcome.COMPLETED
    : evidence.turnStatus === "interrupted"
    ? AgentTurnProviderTerminalOutcome.CANCELLED
    : AgentTurnProviderTerminalOutcome.FAILED;
  const observedAt = timestampFromDate((options.now ?? (() => new Date()))());
  const evidenceSha256 = createHash("sha256").update(result.evidence).digest();
  return create(RecordAgentTurnProviderTerminalRequestSchema, {
    predecessorExecutionLeaseUid: command.predecessorExecutionLeaseUid,
    providerTurnBindingSha256: bindingSha256,
    terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
    outcome,
    sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
    validatorRef: CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
    evidenceSchemaSha256: CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
    evidenceSha256,
    evidence: result.evidence,
    observedAt,
    idempotencyKey: command.idempotencyKey,
  });
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

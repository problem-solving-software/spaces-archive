import { expect, test } from "bun:test";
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
  ProviderTurnCleanupCommandSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
  CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
  encodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import {
  ProviderTurnCleanupRuntimeError,
  runProviderTurnCleanup,
} from "./provider-turn-cleanup-runtime.ts";

const NOW = new Date("2026-07-18T08:00:00.000Z");

test("cleanup-only runtime reads the exact persistent Turn and builds one canonical record request", async () => {
  const command = cleanupCommand();
  let resolvedStateRef: string | undefined;
  let receivedSessionRef: string | undefined;
  let receivedTurnRef: string | undefined;
  const evidence = encodeCodexProviderTerminalEvidence({
    providerSessionRef: command.binding!.providerSessionRef,
    providerTurnRef: command.binding!.providerTurnRef,
    turnStatus: "interrupted",
    completedAt: 1_784_358_000,
  });
  const request = await runProviderTurnCleanup(command, {
    now: () => NOW,
    resolveCodexState(providerStateRef) {
      resolvedStateRef = providerStateRef;
      return {
        executable: "/usr/bin/false",
        cwd: "/private/provider-state",
        environment: {
          HOME: "/private/provider-state",
          CODEX_HOME: "/private/provider-state/.codex",
          PATH: "/usr/bin:/bin",
        },
      };
    },
    async readCodexTerminal(options) {
      receivedSessionRef = options.providerSessionRef;
      receivedTurnRef = options.providerTurnRef;
      return { evidence, interruptSent: true, readAttempts: 2 };
    },
  });

  expect(resolvedStateRef).toBe("spaces.provider-state.codex.default.v1");
  expect(receivedSessionRef).toBe("codex-thread");
  expect(receivedTurnRef).toBe("codex-turn");
  expect(request).toEqual({
    $typeName: "spaces.v1.RecordAgentTurnProviderTerminalRequest",
    predecessorExecutionLeaseUid: "exl_predecessor",
    providerTurnBindingSha256: command.providerTurnBindingSha256,
    terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
    outcome: AgentTurnProviderTerminalOutcome.CANCELLED,
    sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
    validatorRef: CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
    evidenceSchemaSha256: CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
    evidenceSha256: createHash("sha256").update(evidence).digest(),
    evidence,
    observedAt: timestampFromDate(NOW),
    idempotencyKey: "provider-cleanup-one",
  });
});

test("cleanup-only runtime rejects ephemeral, mismatched-state, and changed binding commands before read", async () => {
  for (const mutate of [
    (command: ReturnType<typeof cleanupCommand>) => {
      command.binding!.providerSessionPersistence =
        AgentProviderSessionPersistence.EPHEMERAL;
      command.binding!.providerStateRef = undefined;
    },
    (command: ReturnType<typeof cleanupCommand>) => {
      command.binding!.providerStateRef = undefined;
    },
    (command: ReturnType<typeof cleanupCommand>) => {
      command.providerTurnBindingSha256[0] =
        command.providerTurnBindingSha256[0]! ^ 0xff;
    },
  ]) {
    const command = cleanupCommand();
    mutate(command);
    let reads = 0;
    await expect(runProviderTurnCleanup(command, {
      resolveCodexState() {
        throw new Error("must not resolve");
      },
      async readCodexTerminal() {
        reads += 1;
        throw new Error("must not read");
      },
    })).rejects.toBeInstanceOf(ProviderTurnCleanupRuntimeError);
    expect(reads).toBe(0);
  }
});

function cleanupCommand() {
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: "spaces.provider-state.codex.default.v1",
  });
  return create(ProviderTurnCleanupCommandSchema, {
    predecessorExecutionLeaseUid: binding.establishingExecutionLeaseUid,
    binding,
    providerTurnBindingSha256: createHash("sha256")
      .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding)).digest(),
    harnessRef: "openai.codex-app-server",
    providerRef: "openai",
    idempotencyKey: "provider-cleanup-one",
  });
}

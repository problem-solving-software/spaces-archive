import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  RecordAgentTurnProviderTerminalRequestSchema,
  RecordAgentTurnProviderTerminalResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
  CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
  encodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import {
  createProductionProviderTerminalEvidenceValidatorRegistry,
} from "./codex-provider-terminal-evidence.ts";
import {
  HostProviderTurnCleanupService,
  type ProviderTurnCleanupLedger,
} from "./provider-turn-cleanup-service.ts";

describe("Host provider Turn cleanup service", () => {
  test("derives exact durable ownership and records one verified request", () => {
    const binding = create(AgentTurnProviderBindingSchema, {
      turnUid: "trn_cleanup",
      agentSessionUid: "ags_cleanup",
      providerSessionRef: "codex-thread",
      providerTurnRef: "codex-turn",
      establishingExecutionLeaseUid: "exl_predecessor",
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: "spaces.test.codex-state.v1",
    });
    const evidence = encodeCodexProviderTerminalEvidence({
      providerSessionRef: binding.providerSessionRef,
      providerTurnRef: binding.providerTurnRef,
      turnStatus: "interrupted",
      completedAt: 1_720_000_000,
    });
    const request = create(RecordAgentTurnProviderTerminalRequestSchema, {
      predecessorExecutionLeaseUid: "exl_predecessor",
      providerTurnBindingSha256: createHash("sha256")
        .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding)).digest(),
      terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
      outcome: AgentTurnProviderTerminalOutcome.CANCELLED,
      sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
      validatorRef: CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
      evidenceSchemaSha256: CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
      evidenceSha256: createHash("sha256").update(evidence).digest(),
      evidence,
      observedAt: timestampFromDate(new Date("2024-07-03T09:47:00.500Z")),
      idempotencyKey: "codex-provider-cleanup-one",
    });
    let recorded = 0;
    const ledger: ProviderTurnCleanupLedger = {
      findExecutionLease: () => ({
        lease: create(ExecutionLeaseSchema, {
          executionLeaseUid: "exl_predecessor",
          turnUid: binding.turnUid,
          agentSessionUid: binding.agentSessionUid,
        }),
        state: ExecutionLeaseState.REVOKED,
      }),
      findAgentTurnProviderBinding: () => binding,
      findAgentSession: () => create(AgentSessionSchema, {
        agentSessionUid: binding.agentSessionUid,
        harnessRef: "openai.codex-app-server",
        providerRef: "openai",
        providerSessionRef: binding.providerSessionRef,
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
        providerStateRef: binding.providerStateRef,
      }),
      recordAgentTurnProviderTerminal: (verified) => {
        recorded += 1;
        expect(verified.request).toBe(request);
        expect(verified.binding).toBe(binding);
        expect(verified.harnessRef).toBe("openai.codex-app-server");
        expect(verified.providerRef).toBe("openai");
        return create(RecordAgentTurnProviderTerminalResponseSchema);
      },
    };
    const service = new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    );
    expect(service.recordAgentTurnProviderTerminal(request))
      .toEqual(create(RecordAgentTurnProviderTerminalResponseSchema));
    expect(recorded).toBe(1);
  });

  test("rejects unavailable or changed durable ownership before recording", () => {
    let recorded = 0;
    const ledger = {
      findExecutionLease: () => undefined,
      findAgentTurnProviderBinding: () => undefined,
      findAgentSession: () => undefined,
      recordAgentTurnProviderTerminal: () => {
        recorded += 1;
        return create(RecordAgentTurnProviderTerminalResponseSchema);
      },
    } satisfies ProviderTurnCleanupLedger;
    const service = new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    );
    expect(() => service.recordAgentTurnProviderTerminal(
      create(RecordAgentTurnProviderTerminalRequestSchema, {
        predecessorExecutionLeaseUid: "exl_missing",
      }),
    )).toThrow("predecessor");
    expect(recorded).toBe(0);
  });

  test("rejects an ephemeral provider binding before evidence can be recorded", () => {
    const binding = create(AgentTurnProviderBindingSchema, {
      turnUid: "trn_ephemeral",
      agentSessionUid: "ags_ephemeral",
      providerSessionRef: "codex-thread-ephemeral",
      providerTurnRef: "codex-turn-ephemeral",
      establishingExecutionLeaseUid: "exl_ephemeral",
      providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
    });
    let recorded = 0;
    const ledger: ProviderTurnCleanupLedger = {
      findExecutionLease: () => ({
        lease: create(ExecutionLeaseSchema, {
          executionLeaseUid: "exl_ephemeral",
          turnUid: binding.turnUid,
          agentSessionUid: binding.agentSessionUid,
        }),
        state: ExecutionLeaseState.REVOKED,
      }),
      findAgentTurnProviderBinding: () => binding,
      findAgentSession: () => create(AgentSessionSchema, {
        agentSessionUid: binding.agentSessionUid,
        harnessRef: "openai.codex-app-server",
        providerRef: "openai",
        providerSessionRef: binding.providerSessionRef,
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
      }),
      recordAgentTurnProviderTerminal: () => {
        recorded += 1;
        return create(RecordAgentTurnProviderTerminalResponseSchema);
      },
    };
    const service = new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    );
    expect(() => service.recordAgentTurnProviderTerminal(
      create(RecordAgentTurnProviderTerminalRequestSchema, {
        predecessorExecutionLeaseUid: "exl_ephemeral",
      }),
    )).toThrow("session");
    expect(recorded).toBe(0);
  });
});

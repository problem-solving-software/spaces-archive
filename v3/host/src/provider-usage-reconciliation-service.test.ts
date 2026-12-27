import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  RecordAgentTurnProviderUsageRequestSchema,
  RecordAgentTurnProviderUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  ProviderUsageEvidenceValidatorRegistry,
} from "./provider-usage-evidence.ts";
import {
  HostProviderUsageReconciliationService,
  type ProviderUsageReconciliationLedger,
} from "./provider-usage-reconciliation-service.ts";

describe("provider usage reconciliation service", () => {
  test("derives durable provider ownership and verifies evidence before recording", () => {
    const binding = create(AgentTurnProviderBindingSchema, {
      turnUid: "turn_one",
      agentSessionUid: "ags_one",
      providerSessionRef: "provider-session",
      providerTurnRef: "provider-turn",
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: "provider-state",
    });
    const session = create(AgentSessionSchema, {
      agentSessionUid: "ags_one",
      harnessRef: "harness.test",
      providerRef: "provider.test",
      providerSessionRef: "provider-session",
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: "provider-state",
    });
    const evidenceSchemaSha256 = createHash("sha256")
      .update("spaces.test/provider-usage/v1")
      .digest();
    const evidence = new TextEncoder().encode("provider-usage-proof");
    const occurredAt = create(TimestampSchema, { seconds: 10n });
    const usage = create(TurnUsageSchema, {
      promptTokenCount: 12n,
      completionTokenCount: 3n,
    });
    const request = create(RecordAgentTurnProviderUsageRequestSchema, {
      turnUid: binding.turnUid,
      providerTurnBindingSha256: createHash("sha256")
        .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
        .digest(),
      baseUsageRevisionCount: 2,
      correctedCumulativeUsage: usage,
      providerOccurredAt: occurredAt,
      validatorRef: "spaces.test.provider-usage.v1",
      evidenceSchemaSha256,
      evidenceSha256: createHash("sha256").update(evidence).digest(),
      evidence,
      idempotencyKey: "provider-usage-one",
    });
    let recorded = 0;
    const ledger: ProviderUsageReconciliationLedger = {
      findAgentTurnProviderBinding: () => binding,
      findAgentSession: () => session,
      recordAgentTurnProviderUsage(verified) {
        recorded += 1;
        expect(verified.binding).toEqual(binding);
        expect(verified.harnessRef).toBe(session.harnessRef);
        expect(verified.providerRef).toBe(session.providerRef);
        return create(RecordAgentTurnProviderUsageResponseSchema);
      },
    };
    const service = new HostProviderUsageReconciliationService(
      ledger,
      new ProviderUsageEvidenceValidatorRegistry([{
        validatorRef: request.validatorRef,
        evidenceSchemaSha256,
        validate: () => ({
          correctedCumulativeUsage: usage,
          providerOccurredAt: occurredAt,
        }),
      }]),
    );

    expect(service.recordAgentTurnProviderUsage(request))
      .toEqual(create(RecordAgentTurnProviderUsageResponseSchema));
    expect(recorded).toBe(1);

    const badDigest = create(RecordAgentTurnProviderUsageRequestSchema, {
      ...request,
      evidenceSha256: new Uint8Array(32),
    });
    expect(() => service.recordAgentTurnProviderUsage(badDigest))
      .toThrow("evidence digest is invalid");
    expect(recorded).toBe(1);

    session.providerSessionPersistence =
      AgentProviderSessionPersistence.EPHEMERAL;
    expect(() => service.recordAgentTurnProviderUsage(request))
      .toThrow("provider usage session is unavailable");
    expect(recorded).toBe(1);
  });
});

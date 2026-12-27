import {
  create,
} from "@bufbuild/protobuf";

import {
  DispatchStatus,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CompleteExecutionLeaseRequestSchema,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import type {
  NativeHostBridgeClient,
} from "./native-host-bridge.ts";
import {
  encodeNativeHostWorkerAbsenceBody,
  NativeHostBridgeError,
} from "./native-host-bridge.ts";
import {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";
import {
  signedLease,
  signedRecoveryLease,
  waitForLeaseState,
} from "./x-native-host-worker-acceptance-group1.ts";

import {
  agentSession,
  completionText,
  materializedContext,
  prepareLedger,
  prepareResumableCrash,
  requireAcceptance,
  requireProjection,
  runLiveCodexAcceptance,
  timestampFromDate,
  timestampMilliseconds,
  waitUntilDate,
} from "./z-x-native-host-worker-acceptance-group0-group0.ts";

export const WORKER_REF = "spaces.worker.runtime-v1";

export const hostWorkerAcceptanceScenarios = [
  "success",
  "crash",
  "resume",
  "protocol",
  "cancel",
  "live",
] as const;

export type HostWorkerAcceptanceScenario = typeof hostWorkerAcceptanceScenarios[number];

export async function runNativeHostWorkerAcceptance(
  scenario: HostWorkerAcceptanceScenario,
  bridge: NativeHostBridgeClient,
  security: DurableHostSecurityStore,
): Promise<void> {
  const ledgerPath = `${bridge.databasePath}.worker-${scenario}`;
  if (scenario === "live") {
    await runLiveCodexAcceptance(bridge, security, ledgerPath);
    return;
  }
  let ledger = new DurableSpaceLedgerRepository(ledgerPath);
  try {
    prepareLedger(ledger);
    const lease = signedLease(
      security,
      scenario === "crash"
        ? "crash"
        : scenario === "resume"
        ? "resume"
        : scenario === "cancel"
        ? "cancel"
        : "none",
      false,
    );
    ledger.issueAgentTurnExecutionLease(lease, agentSession(false), materializedContext(false));

    if (scenario === "protocol") {
      // Establish the signed key descriptor, then prove the packaged Worker composition
      // rejects a malformed generated protobuf body without consuming the lease.
      let rejected = false;
      try {
        await bridge.workerStart(1n, Uint8Array.of(0xff, 0xff));
      } catch (error) {
        rejected = error instanceof NativeHostBridgeError;
      }
      requireAcceptance(rejected, "E13_MALFORMED_FRAME_ACCEPTED");
      requireAcceptance(
        ledger.findExecutionLease(lease.executionLeaseUid)?.state === ExecutionLeaseState.ISSUED,
        "E13_LEASE_STATE_CHANGED",
      );
      return;
    }

    const frame = canonicalProtoBytes(ExecutionLeaseSchema, lease);
    const coordinator = new HostWorkerExecutionCoordinator(
      ledger,
      new NativeHostWorkerRelay(bridge),
    );

    if (scenario === "cancel") {
      const execution = coordinator.execute(frame);
      await waitForLeaseState(ledger, lease.executionLeaseUid, ExecutionLeaseState.CONSUMED);
      const request = create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: lease.executionLeaseUid,
        reasonRef: "turn_cancelled",
      });
      const forceAt = timestampFromDate(new Date(Date.now() + 1_000));
      const cancellation = coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        forceAt,
      );
      void cancellation.catch(() => {
        // The blocked graceful lane loses to trusted force cleanup and may close later.
      });
      await waitUntilDate(new Date(timestampMilliseconds(forceAt) + 50));
      const forced = await coordinator.forceInterruptedGenerationForSupervisorCleanup(
        lease.executionLeaseUid,
        1n,
      );
      const result = await execution;
      requireAcceptance(
        result.outcome === "interrupted" && forced.outcome === "interrupted" &&
          !result.workerAcknowledged &&
          result.acknowledgement.state === ExecutionLeaseState.REVOKED &&
          result.acknowledgement.turn?.status === TurnStatus.CANCELLED,
        "E13_FORCED_CLEANUP_RESULT_INVALID",
      );
      requireProjection(ledger, TurnStatus.CANCELLED, DispatchStatus.FAILED);
      requireAcceptance(
        ledger.findExecutionLease(lease.executionLeaseUid)?.state ===
            ExecutionLeaseState.REVOKED &&
          ledger.findAgentSession("ags_acceptance")?.state === AgentSessionState.READY &&
          ledger.findExecutionLeaseInterruptionFinalization(lease.executionLeaseUid) !== undefined &&
          ledger.listPendingExecutionLeaseInterruptions().length === 0 &&
          ledger.lastSequence("spc_acceptance") === 4n,
        "E13_FORCED_CLEANUP_DURABLE_TRUTH_INVALID",
      );
      const replay = await coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        forceAt,
      );
      requireAcceptance(
        replay.replayed && !replay.deliveryRequired && !replay.completionWon,
        "E13_FORCED_CLEANUP_REPLAY_INVALID",
      );
      return;
    }

    if (scenario === "crash") {
      let rejected = false;
      try {
        await coordinator.execute(frame);
      } catch {
        rejected = true;
      }
      requireAcceptance(rejected, "E8_CRASH_NOT_OBSERVED");
      requireProjection(ledger, TurnStatus.FAILED, DispatchStatus.FAILED);
      requireAcceptance(
        ledger.findExecutionLease(lease.executionLeaseUid)?.state === ExecutionLeaseState.COMPLETED &&
          ledger.findAgentSession("ags_acceptance")?.state === AgentSessionState.FAILED &&
          ledger.lastSequence("spc_acceptance") === 4n,
        "E8_RECONCILIATION_INVALID",
      );
      // Reconciliation is explicitly idempotent for the nonresumable half of E8.
      ledger.reconcileNonresumableAgentTurnCrash(lease.executionLeaseUid, {
        $typeName: "spaces.v1.Error",
        code: 11,
        message: "worker execution terminated",
        retryable: true,
        details: [],
      });
      requireAcceptance(ledger.lastSequence("spc_acceptance") === 4n, "E8_DUPLICATE_FAILURE");
      return;
    }

    if (scenario === "resume") {
      prepareResumableCrash(ledger, lease);
      requireProjection(ledger, TurnStatus.RUNNING, DispatchStatus.RUNNING);
      requireAcceptance(
        ledger.findExecutionLease(lease.executionLeaseUid)?.state === ExecutionLeaseState.REVOKED &&
          ledger.findAgentSession("ags_acceptance")?.state === AgentSessionState.DISCONNECTED &&
          ledger.findAgentSession("ags_acceptance")?.providerSessionRef ===
            "test-only-provider-session-v1" &&
          completionText(ledger, "trn_acceptance") === "res" &&
          ledger.lastSequence("spc_acceptance") === 4n,
        "E8_RESUMABLE_DISCONNECT_INVALID",
      );
      const successor = signedRecoveryLease(security, lease);
      ledger.issueCompatibleAgentTurnSuccessorLease(successor);
      const resumed = await new HostWorkerExecutionCoordinator(
        ledger,
        new NativeHostWorkerRelay(bridge),
      ).execute(canonicalProtoBytes(ExecutionLeaseSchema, successor));
      requireAcceptance(resumed.outcome === "completed", "E8_RESUMABLE_RESULT_INVALID");
      requireAcceptance(
        resumed.completion.finalProgressSeq === 2n &&
          ledger.findExecutionLease(successor.executionLeaseUid)?.state ===
            ExecutionLeaseState.COMPLETED &&
          ledger.findAgentSession("ags_acceptance")?.state === AgentSessionState.READY &&
          completionText(ledger, "trn_acceptance") === "resumed" &&
          ledger.lastSequence("spc_acceptance") === 6n,
        "E8_RESUMABLE_SUCCESSOR_INVALID",
      );
      requireProjection(ledger, TurnStatus.COMPLETED, DispatchStatus.COMPLETED);
      return;
    }

    const result = await coordinator.execute(frame);
    requireAcceptance(result.outcome === "completed", "E2_RESULT_INVALID");
    requireAcceptance(
      result.completion.agentTurn?.terminalStatus === TurnStatus.COMPLETED,
      "E2_COMPLETION_INVALID",
    );
    requireProjection(ledger, TurnStatus.COMPLETED, DispatchStatus.COMPLETED);
    requireAcceptance(
      completionText(ledger, "trn_acceptance") === "completed:trn_acceptance" &&
        ledger.findExecutionLease(lease.executionLeaseUid)?.state === ExecutionLeaseState.COMPLETED &&
        ledger.findAgentSession("ags_acceptance")?.state === AgentSessionState.READY &&
        ledger.lastSequence("spc_acceptance") === 5n,
      "E2_DURABLE_PROJECTION_INVALID",
    );

    // Query after the terminal Worker exchange while this Host bridge remains available.
    // Crash recovery queries through a replacement Host session; the native verifier matrix
    // separately proves that reset only records absence after direct reap and group ESRCH.
    const generation = ledger.findExecutionLeaseWorkerGeneration(
      lease.executionLeaseUid,
    );
    requireAcceptance(generation !== undefined, "E2_WORKER_GENERATION_MISSING");
    const expectedAbsence = encodeNativeHostWorkerAbsenceBody(generation);
    requireAcceptance(
      Buffer.from(await bridge.workerProveAbsence(generation))
          .equals(Buffer.from(expectedAbsence)) &&
        Buffer.from(await bridge.workerProveAbsence(generation))
          .equals(Buffer.from(expectedAbsence)),
      "E2_WORKER_ABSENCE_PROOF_INVALID",
    );

    const replay = await coordinator.execute(frame);
    requireAcceptance(replay.outcome === "completed", "E6_REPLAY_RESULT_INVALID");
    requireAcceptance(
      replay.replayed && replay.generation === 0n &&
        Buffer.from(canonicalProtoBytes(CompleteExecutionLeaseRequestSchema, replay.completion))
          .equals(Buffer.from(canonicalProtoBytes(
            CompleteExecutionLeaseRequestSchema,
            result.completion,
          ))),
      "E6_DURABLE_REPLAY_INVALID",
    );
    requireAcceptance(
      ledger.lastSequence("spc_acceptance") === 5n &&
        completionText(ledger, "trn_acceptance") === "completed:trn_acceptance",
      "E6_DUPLICATE_EFFECT",
    );

    ledger.close();
    ledger = new DurableSpaceLedgerRepository(ledgerPath);
    requireProjection(ledger, TurnStatus.COMPLETED, DispatchStatus.COMPLETED);
    requireAcceptance(
      ledger.lastSequence("spc_acceptance") === 5n &&
        completionText(ledger, "trn_acceptance") === "completed:trn_acceptance",
      "E2_RESTART_REBUILD_INVALID",
    );
  } finally {
    ledger.close();
  }
}

import {
create
} from "@bufbuild/protobuf";
import { ErrorCode,ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
AgentProviderSessionPersistence,
ExecutionLeaseSchema,
ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
WorkerLeaseExchangeRequestSchema,
WorkerLeaseExchangeResponseSchema,
type CompleteExecutionLeaseRequest
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";
import {
type DurableAgentTurnAskPreparedResolution,
type DurableSpaceLedgerRepository
} from "./durable-space-ledger.ts";
import * as asks from "./host-worker-execution-asks.ts";
import * as cancellation from "./host-worker-execution-cancellation.ts";
import {
HostWorkerExecutionError,
type HostWorkerExecutionResult,
type HostWorkerInterruptedResult
} from "./host-worker-execution-contracts.ts";
import * as deadlines from "./host-worker-execution-deadlines.ts";
import { acquireInstalledProviderSeal } from "./host-worker-execution-provider-seal.ts";
import * as recovery from "./host-worker-execution-recovery.ts";
import * as intelligenceDelivery from "./host-worker-execution-intelligence-delivery.ts";
import {
coordinatorState,
type ActiveAgentTurnAsk,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";

export async function execute(owner: CoordinatorOwner, leaseFrame: Uint8Array): Promise<HostWorkerExecutionResult> {
  const context = coordinatorState(owner);
    const lease = utilities.decodeCanonical(
      ExecutionLeaseSchema,
      leaseFrame,
      context.maximumFrameBytes,
      "INVALID_EXECUTION_LEASE",
    );
    let stored = context.ledger.findExecutionLease(lease.executionLeaseUid);
    if (
      stored === undefined ||
      !utilities.equalBytes(
        canonicalProtoBytes(ExecutionLeaseSchema, stored.lease),
        canonicalProtoBytes(ExecutionLeaseSchema, lease),
      )
    ) {
      throw new HostWorkerExecutionError("EXECUTION_LEASE_BINDING_MISMATCH");
    }
    const synchronouslyRecovered =
      recovery.recoverPendingInterruptions(owner);
    stored = context.ledger.findExecutionLease(lease.executionLeaseUid);
    if (
      stored === undefined ||
      !utilities.equalBytes(
        canonicalProtoBytes(ExecutionLeaseSchema, stored.lease),
        canonicalProtoBytes(ExecutionLeaseSchema, lease),
      )
    ) {
      throw new HostWorkerExecutionError("EXECUTION_LEASE_BINDING_MISMATCH");
    }
    const mustAwaitRecoveryBarrier =
      synchronouslyRecovered > 0 ||
      context.pendingInterruptionRecovery !== undefined ||
      recovery.hasPendingInterruptionRecovery(context);
    if (mustAwaitRecoveryBarrier) {
      await recovery.recoverPendingInterruptionsUntilSettled(owner);
      stored = context.ledger.findExecutionLease(lease.executionLeaseUid);
      if (
        stored === undefined ||
        !utilities.equalBytes(
          canonicalProtoBytes(ExecutionLeaseSchema, stored.lease),
          canonicalProtoBytes(ExecutionLeaseSchema, lease),
        )
      ) {
        throw new HostWorkerExecutionError("EXECUTION_LEASE_BINDING_MISMATCH");
      }
    }
    if (stored.state === ExecutionLeaseState.COMPLETED) {
      const completion = context.ledger.findExecutionLeaseCompletion(lease.executionLeaseUid);
      if (completion === undefined) {
        throw new HostWorkerExecutionError("EXECUTION_COMPLETION_JOURNAL_MISSING");
      }
      return {
        outcome: "completed",
        generation: 0n,
        completion: completion.request,
        workerAcknowledged: false,
        replayed: true,
      };
    }
    if (
      stored.state === ExecutionLeaseState.REVOKED ||
      stored.state === ExecutionLeaseState.EXPIRED
    ) {
      const acknowledgement = context.ledger
        .findExecutionLeaseInterruptionFinalization(
          lease.executionLeaseUid,
        ) ??
        context.ledger.findBudgetConsumedLeaseSupersession(
          lease.executionLeaseUid,
        )?.finalization;
      if (acknowledgement !== undefined) {
        return {
          outcome: "interrupted",
          generation: 0n,
          acknowledgement,
          workerAcknowledged: false,
          replayed: true,
        };
      }
    }
    if (
      stored.state !== ExecutionLeaseState.ISSUED ||
      context.activeExecutions.has(lease.executionLeaseUid)
    ) {
      throw new HostWorkerExecutionError("EXECUTION_LEASE_REPLAYED");
    }
    const launchProfile = utilities.selectWorkerLaunchProfile(context.ledger, lease);
    const acquiredProviderSeal = await acquireInstalledProviderSeal(context.relay as typeof context.relay & { installedClaudeCodeSeal?: () => Uint8Array | Promise<Uint8Array> }, launchProfile);
    const installedProviderSeal: InstalledProviderSeal | undefined = acquiredProviderSeal?.providerSeal;
    let generation: bigint;
    try {
      generation = context.ledger.allocateExecutionLeaseWorkerGeneration(
        lease.executionLeaseUid,
        context.scheduler.now(),
        installedProviderSeal,
      );
    } catch (error) {
      throw new HostWorkerExecutionError("WORKER_GENERATION_ALLOCATION_FAILED", {
        cause: error,
      });
    }
    const active: ActiveExecution = {
      generation,
      terminal: utilities.deferred<HostWorkerInterruptedResult>(),
      recoverySettlement: utilities.deferred<void>(),
      interruptionKind: "terminal",
      interruptionCommitted: false,
      terminalSettled: false,
      gracefulFinalized: false,
      withdrawn: false,
      forceRetryCount: 0,
      preconsumeCleanupConfirmed: false,
      executionDone: utilities.deferred<void>(),
      executionSettled: false,
    };
    void active.recoverySettlement.promise.catch(() => {});
    void active.terminal.promise.then(
      () => active.recoverySettlement.resolve(),
      () => {},
    );
    context.activeExecutions.set(lease.executionLeaseUid, active);
    let consumed = false;
    let providerBound = false;
    let providerRecoveryBound = false;
    let completed = false;
    let abortAttempted = false;

    try {
      let requestFrame = await context.relay.start(
        generation,
        utilities.copy(leaseFrame),
        launchProfile,
        installedProviderSeal,
      );
      let exchangeRequest = utilities.decodeCanonical(
        WorkerLeaseExchangeRequestSchema,
        requestFrame,
        context.maximumFrameBytes,
        "INVALID_WORKER_EXCHANGE_REQUEST",
      );
      let completion: CompleteExecutionLeaseRequest | undefined;
      while (true) {
        const request = exchangeRequest.request;
        if (request.case === undefined) {
          throw new HostWorkerExecutionError("INVALID_WORKER_EXCHANGE_REQUEST");
        }
        if (request.value.executionLeaseUid !== lease.executionLeaseUid) {
          throw new HostWorkerExecutionError("EXECUTION_LEASE_BINDING_MISMATCH");
        }
        if (
          active.interruptionCommitted &&
          request.case === "reportUsage" &&
          !request.value.settlementAfterRevocation
        ) {
          // The authenticated Worker could have issued this ordinary report
          // immediately before the cutoff. Return a non-acknowledgement rather
          // than waiting on terminal truth: the Worker can then retry its
          // already-observed cumulative through the sole settlement window.
          const nextFrame = Promise.resolve(context.relay.advance(
            generation,
            canonicalProtoBytes(
              WorkerLeaseExchangeResponseSchema,
              create(WorkerLeaseExchangeResponseSchema, {
                response: {
                  case: "reportUsage",
                  value: { stopRequired: true },
                },
              }),
            ),
          ));
          const next = await Promise.race([
            nextFrame.then((frame) => ({ case: "frame" as const, frame })),
            active.terminal.promise.then((result) => ({
              case: "terminal" as const,
              result,
            })),
          ]);
          if (next.case === "terminal") {
            completed = true;
            return next.result;
          }
          requestFrame = next.frame;
          exchangeRequest = utilities.decodeCanonical(
            WorkerLeaseExchangeRequestSchema,
            requestFrame,
            context.maximumFrameBytes,
            "INVALID_WORKER_EXCHANGE_REQUEST",
          );
          continue;
        }
        if (
          active.interruptionCommitted &&
          request.case !== "acknowledgeInterruption" &&
          !(
            request.case === "reportUsage" &&
            request.value.settlementAfterRevocation
          )
        ) {
          return await active.terminal.promise;
        }
        if (
          active.agentTurnAsk?.phase === "waitingAcknowledgement" &&
          request.case !== "acknowledgeAskResolution"
        ) {
          throw new HostWorkerExecutionError(
            "AGENT_TURN_ASK_ACKNOWLEDGEMENT_REQUIRED",
          );
        }
        let response;
        let accountingSuspensions:
          ReturnType<
            DurableSpaceLedgerRepository[
              "listAccountingCapSiblingSuspensionsForTrigger"
            ]
          > = [];
        let intelligenceAccountingSuspensions: readonly {
          readonly turnUid: string;
        }[] = [];
        switch (request.case) {
          case "consume": {
            if (consumed) throw new HostWorkerExecutionError("EXECUTION_LEASE_REPLAYED");
            utilities.requireExactConsume(lease, request.value);
            const consumedLease = context.ledger.consumeExecutionLease(request.value);
            if (consumedLease.consumedAt === undefined || lease.expiresAt === undefined) {
              throw new HostWorkerExecutionError("EXECUTION_LEASE_DEADLINE_MISSING");
            }
            deadlines.armExecutionDeadline(owner,
              active,
              lease,
              consumedLease.consumedAt,
            );
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "consume",
                value: consumedLease,
              },
            });
            providerBound = consumedLease.agentSession?.providerSessionRef !== undefined;
            providerRecoveryBound =
              consumedLease.providerTurnBinding?.providerSessionPersistence ===
                AgentProviderSessionPersistence.PERSISTENT &&
              consumedLease.providerTurnBinding.providerStateRef !== undefined &&
              consumedLease.providerTurnBinding.providerStateRef.length > 0;
            consumed = true;
            break;
          }
          case "bindProvider":
            if (!consumed) throw new HostWorkerExecutionError("EXECUTION_LEASE_NOT_CONSUMED");
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "bindProvider",
                value: context.ledger.bindAgentSessionProvider(request.value),
              },
            });
            providerBound = true;
            break;
          case "bindTurnProvider":
            if (!consumed || !providerBound) {
              throw new HostWorkerExecutionError("PROVIDER_SESSION_NOT_BOUND");
            }
            const bindingResponse = context.ledger.bindAgentTurnProvider(request.value);
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "bindTurnProvider",
                value: bindingResponse,
              },
            });
            providerRecoveryBound =
              bindingResponse.binding?.providerSessionPersistence ===
                AgentProviderSessionPersistence.PERSISTENT &&
              bindingResponse.binding.providerStateRef !== undefined &&
              bindingResponse.binding.providerStateRef.length > 0;
            break;
          case "reportProgress":
            if (!consumed) throw new HostWorkerExecutionError("EXECUTION_LEASE_NOT_CONSUMED");
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "reportProgress",
                value: context.ledger.reportAgentTurnProgress(request.value),
              },
            });
            break;
          case "reportUsage":
            if (!consumed) throw new HostWorkerExecutionError("EXECUTION_LEASE_NOT_CONSUMED");
            if (
              request.value.settlementAfterRevocation !== active.interruptionCommitted ||
              (active.interruptionCommitted &&
                active.interruptionSha256 === undefined)
            ) {
              throw new HostWorkerExecutionError("INVALID_USAGE_SETTLEMENT_PHASE");
            }
            const intelligenceSuspensionAlreadyPersisted = context.ledger
              .listAccountingCapIntelligenceSuspensionsForTrigger(
                lease.executionLeaseUid, request.value.idempotencyKey).length > 0;
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "reportUsage",
                value: context.ledger.reportAgentTurnLeaseUsage(
                  lease.workerRef,
                  request.value,
                  active.interruptionCommitted
                    ? {
                      workerGeneration: active.generation,
                      interruptionSha256: active.interruptionSha256!,
                    }
                    : undefined,
                ),
              },
            });
            accountingSuspensions =
              context.ledger.listAccountingCapSiblingSuspensionsForTrigger(
                lease.executionLeaseUid,
                request.value.idempotencyKey,
              );
            intelligenceAccountingSuspensions = intelligenceSuspensionAlreadyPersisted
              ? [] : context.ledger.listAccountingCapIntelligenceSuspensionsForTrigger(
                lease.executionLeaseUid, request.value.idempotencyKey);
            break;
          case "reportWorkEffectResult":
            throw new HostWorkerExecutionError(
              "WORK_EFFECT_EXECUTION_UNAVAILABLE",
            );
          case "reportBridgeDeliveryResult":
            throw new HostWorkerExecutionError(
              "BRIDGE_DELIVERY_EXECUTION_UNAVAILABLE",
            );
          case "requestAsk": {
            if (
              !consumed ||
              context.agentTurnAskRuntime === undefined ||
              active.agentTurnAsk !== undefined
            ) {
              throw new HostWorkerExecutionError(
                "AGENT_TURN_ASK_EXECUTION_UNAVAILABLE",
              );
            }
            let binding;
            try {
              binding = context.ledger.raiseAgentTurnAsk({
                askUid: context.agentTurnAskRuntime.allocateAskUid(),
                workerGeneration: generation,
                request: request.value,
              }, context.scheduler.now());
            } catch (error) {
              throw error;
            }
            if (context.activeAgentTurnAsks.has(binding.ask.askUid)) {
              throw new HostWorkerExecutionError(
                "AGENT_TURN_ASK_EXECUTION_REPLAYED",
              );
            }
            const slot: ActiveAgentTurnAsk = {
              askUid: binding.ask.askUid,
              executionLeaseUid: lease.executionLeaseUid,
              prepared: utilities.deferred<DurableAgentTurnAskPreparedResolution>(),
              finalized: utilities.deferred<void>(),
              phase: "waitingResolution",
            };
            active.agentTurnAsk = slot;
            context.activeAgentTurnAsks.set(slot.askUid, slot);
            asks.armAgentTurnAskDeadline(owner, active, slot, binding.ask);
            const durablePrepared =
              context.ledger.findAgentTurnAskPreparedResolution(slot.askUid);
            if (durablePrepared !== undefined) {
              slot.prepared.resolve(durablePrepared);
            }
            const winner = await Promise.race([
              slot.prepared.promise.then((prepared) => ({
                case: "prepared" as const,
                prepared,
              })),
              active.terminal.promise.then((result) => ({
                case: "terminal" as const,
                result,
              })),
            ]);
            if (winner.case === "terminal") {
              completed = true;
              return winner.result;
            }
            if (active.interruptionCommitted) {
              completed = true;
              return await active.terminal.promise;
            }
            utilities.requireExactAgentTurnAskDelivery(
              winner.prepared.response,
              slot,
              generation,
              binding.runtimeBindingSha256,
            );
            slot.delivery = winner.prepared;
            slot.phase = "waitingAcknowledgement";
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "requestAsk",
                value: winner.prepared.response,
              },
            });
            break;
          }
          case "acknowledgeAskResolution": {
            const slot = active.agentTurnAsk;
            const prepared = slot?.delivery?.response.preparedResolution;
            if (
              !consumed ||
              context.agentTurnAskRuntime === undefined ||
              slot === undefined ||
              slot.phase !== "waitingAcknowledgement" ||
              prepared === undefined ||
              request.value.askUid !== slot.askUid ||
              request.value.executionLeaseUid !== slot.executionLeaseUid ||
              !utilities.equalBytes(
                request.value.deliverySha256,
                prepared.deliverySha256,
              )
            ) {
              throw new HostWorkerExecutionError(
                "AGENT_TURN_ASK_ACKNOWLEDGEMENT_MISMATCH",
              );
            }
            const acknowledgement =
              context.ledger.acknowledgeAgentTurnAskResolution(
                request.value,
                generation,
                context.scheduler.now(),
              );
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "acknowledgeAskResolution",
                value: acknowledgement.response,
              },
            });
            asks.releaseAgentTurnAsk(owner, active, slot);
            slot.finalized.resolve();
            break;
          }
          case "acknowledgeInterruption":
            if (!consumed || !active.interruptionCommitted) {
              throw new HostWorkerExecutionError("EXECUTION_INTERRUPTION_NOT_ACTIVE");
            }
            completed = true;
            return await cancellation.finalizeInterruption(owner, active, request.value);
          case "complete": {
            if (!consumed) throw new HostWorkerExecutionError("EXECUTION_LEASE_NOT_CONSUMED");
            completion = request.value;
            response = create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "complete",
                value: context.ledger.completeExecutionLease(completion),
              },
            });
            completed = true;
            try {
              const acknowledgement = await context.relay.finish(
                generation,
                utilities.boundedCanonical(WorkerLeaseExchangeResponseSchema, response, context.maximumFrameBytes),
              );
              if (acknowledgement.byteLength !== 0) {
                throw new HostWorkerExecutionError("INVALID_WORKER_TERMINAL_ACK");
              }
              return {
                outcome: "completed",
                generation,
                completion,
                workerAcknowledged: true,
                replayed: false,
              };
            } catch {
              abortAttempted = true;
              try {
                await context.relay.abort(
                  generation,
                  utilities.boundedCanonical(
                    ErrorSchema,
                    create(ErrorSchema, {
                      code: ErrorCode.UNAVAILABLE,
                      message: "terminal acknowledgement lost",
                      retryable: true,
                    }),
                    context.maximumFrameBytes,
                  ),
                );
              } catch {
                // Durable completion remains authoritative; relay cleanup is idempotent.
              }
              return {
                outcome: "completed",
                generation,
                completion,
                workerAcknowledged: false,
                replayed: false,
              };
            }
          }
        }
        for (const suspension of accountingSuspensions) {
          if (
            suspension.priorLeaseState === ExecutionLeaseState.CONSUMED &&
            suspension.finalization === undefined
          ) {
            owner.adoptAccountingCapSiblingSuspension(
              suspension.executionLeaseUid,
            );
          }
        }
        const nextFrame = Promise.resolve(context.relay.advance(
            generation,
            utilities.boundedCanonical(
              WorkerLeaseExchangeResponseSchema,
              response,
              context.maximumFrameBytes,
            ),
          ));
        for (const suspension of accountingSuspensions) {
          if (suspension.finalization !== undefined) continue;
          if (
            suspension.priorLeaseState === ExecutionLeaseState.ISSUED &&
            suspension.pendingGenerationTeardown?.receipt !== undefined
          ) continue;
          owner.deliverAccountingCapSiblingSuspension(
            suspension.executionLeaseUid,
            suspension.priorLeaseState,
          );
        }
        intelligenceDelivery.deliverIntelligenceAccountingSuspensions(
          owner,
          intelligenceAccountingSuspensions,
        );
        const next = await Promise.race([
          nextFrame.then((frame) => ({ case: "frame" as const, frame })),
          active.terminal.promise.then((result) => ({ case: "terminal" as const, result })),
        ]);
        if (next.case === "terminal") {
          completed = true;
          return next.result;
        }
        requestFrame = next.frame;
        exchangeRequest = utilities.decodeCanonical(
          WorkerLeaseExchangeRequestSchema,
          requestFrame,
          context.maximumFrameBytes,
          "INVALID_WORKER_EXCHANGE_REQUEST",
        );
      }
    } catch (error) {
      if (!consumed && active.preconsumeCancellationState !== undefined) {
        if (!active.preconsumeCleanupConfirmed) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError("WORKER_PRECONSUME_ABORT_FAILED", {
              cause: new AggregateError([error, cleanupError]),
            });
          }
        }
        completed = true;
        return {
          outcome: "cancelledBeforeConsume",
          generation,
          state: active.preconsumeCancellationState,
          replayed: false,
        };
      }
      if (active.interruptionCommitted) {
        completed = true;
        return await active.terminal.promise;
      }
      if (consumed && !completed && !active.interruptionCommitted) {
        try {
          const crash = create(ErrorSchema, {
            code: ErrorCode.UNAVAILABLE,
            message: "worker execution terminated",
            retryable: true,
          });
          if (providerRecoveryBound) {
            context.ledger.disconnectResumableAgentTurnExecution(
              lease.executionLeaseUid,
              crash,
            );
          } else {
            context.ledger.reconcileNonresumableAgentTurnCrash(
              lease.executionLeaseUid,
              crash,
            );
          }
          completed = true;
        } catch (reconciliationError) {
          error = new HostWorkerExecutionError("WORKER_CRASH_RECONCILIATION_FAILED", {
            cause: new AggregateError([error, reconciliationError]),
          });
        }
      }
      if (!active.interruptionCommitted && !abortAttempted) {
        abortAttempted = true;
        try {
          await context.relay.abort(
            generation,
            utilities.boundedCanonical(
              ErrorSchema,
              create(ErrorSchema, {
                code: ErrorCode.UNAVAILABLE,
                message: "worker execution aborted",
                retryable: true,
              }),
              context.maximumFrameBytes,
            ),
          );
        } catch {
          // Cleanup failure cannot replace the durable/protocol failure. Relay
          // implementations are required to make repeated aborts harmless.
        }
      }
      throw error;
    } finally {
      active.executionSettled = true;
      active.executionDone?.resolve();
      if (
        completed || active.terminalSettled ||
        (!active.interruptionCommitted &&
          (active.preconsumeCancellationState === undefined ||
            active.preconsumeCleanupConfirmed))
      ) {
        deadlines.cancelDeadlines(owner, active);
        const current = context.activeExecutions.get(lease.executionLeaseUid);
        if (current === active) context.activeExecutions.delete(lease.executionLeaseUid);
      }
    }
  }

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DURABLE_LEDGER_BOOT_DEPENDENCIES,
  openDurableLedgerRuntime,
  type DurableLedgerBootDependencies,
  type DurableLedgerRecoveryHooks,
} from "./durable-ledger-boot.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  BUDGET_UID,
  createRequest,
  NOW,
  seed,
} from "./durable-budget-admission-helpers.ts";

function temporaryLedgerPath(): { readonly directory: string; readonly path: string } {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-ledger-boot-"));
  return { directory, path: join(directory, "host.sqlite3") };
}

function recoveryHooks(
  overrides: Partial<DurableLedgerRecoveryHooks> = {},
): DurableLedgerRecoveryHooks {
  return {
    runtimeReady: () => {},
    validateProviderUsageReconciliation: () => {},
    materializeExpiredGrantPrompts: () => {},
    validateAgentTurnAskBindings: () => {},
    materializeExpiredBudgetAsks: () => {},
    expireVoiceRouteAskIfDue: () => {},
    reconcileBundleStages: () => {},
    ...overrides,
  };
}

test("runs recovery hooks and validators in the base constructor order", () => {
  const fixture = temporaryLedgerPath();
  try {
    const seeded = new DurableSpaceLedgerRepository(fixture.path, () => new Date(NOW));
    seed(seeded);
    seeded.createBudget(BUDGET_UID, createRequest(), "prn_owner");
    seeded.close();

    const sequence: string[] = [];
    const recoveryOperations = new Proxy(
      { ...DURABLE_LEDGER_BOOT_DEPENDENCIES.recoveryOperations },
      {
        get(target, property, receiver) {
          const operation = Reflect.get(target, property, receiver);
          if (typeof operation !== "function") return operation;
          return (...args: unknown[]) => {
            sequence.push(String(property));
            return Reflect.apply(operation, target, args);
          };
        },
      },
    );
    const hooks = recoveryHooks({
      materializeExpiredGrantPrompts: () => {
        sequence.push("materializeExpiredGrantPrompts");
      },
      validateProviderUsageReconciliation: () => {
        sequence.push("validateProviderUsageReconciliation");
      },
      validateAgentTurnAskBindings: () => {
        sequence.push("validateAgentTurnAskBindings");
      },
    });
    const runtime = openDurableLedgerRuntime(
      fixture.path,
      () => new Date(NOW),
      {},
      hooks,
      { ...DURABLE_LEDGER_BOOT_DEPENDENCIES, recoveryOperations },
    );
    runtime.close();
    runtime.database.close(false);

    expect(sequence).toEqual([
      "reconcileRequiredParticipants",
      "pinGrantEvaluatorAuthority",
      "pinGrantPromptPolicy",
      "sweepBudgetReservations",
      "materializeExpiredGrantPrompts",
      "materializeExpiredWireAsks",
      "auditUsageAccountingProjection",
      "validateProviderUsageReconciliation",
      "validateDispatchAggregateAccounting",
      "validateBudgetSnapshotSequences",
      "validateAskBudgetOverrideState",
      "validateBudgetThresholdMarkers",
      "validateBudgetBindingLifecycle",
      "validateBudgetCapReplans",
      "validateBudgetConsumedLeaseSupersessions",
      "validateAccountingCapSiblingSuspensions",
      "validateBudgetPreconsumeGenerationTeardowns",
      "validateBudgetRevisionProjection",
      "validateExecutionLeaseGrantProjection",
      "validateGrantRevocationJournals",
      "validateGrantExpiryJournal",
      "validateAutonomyLeaseAuthorityProjection",
      "validateAutonomyApprovalProjection",
      "validatePendingAskCapacity",
      "validatePendingAskInventoryHistory",
      "validatePendingAskHostInventoryHistory",
      "validateAskQueryProjection",
      "validateAskTemporalMemberships",
      "validateWireAskOwners",
      "validateVoiceRouteAskOwners",
      "validateAgentTurnAskBindings",
      "validateAgentSessionAttentionStates",
      "validateWorkOwnershipProjection",
      "validatePrincipalAuthorizationMirror",
      "validateWorkStartEligibility",
      "validateWorkStartDenials",
      "validateGrantPromptSubstrate",
      "decodeStoredCanonical",
      "validateStoredBudgetMirrors",
      "budgetView",
    ]);
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("closes the database without throwing pending queries after a boot failure", () => {
  const closeArguments: unknown[][] = [];
  let openedDatabase: Database | undefined;
  const dependencies: DurableLedgerBootDependencies = {
    ...DURABLE_LEDGER_BOOT_DEPENDENCIES,
    openDatabase: (path) => {
      const database = new Database(path, { create: true, strict: true });
      const close = database.close.bind(database);
      database.close = (...args: unknown[]) => {
        closeArguments.push(args);
        return close(...args as []);
      };
      openedDatabase = database;
      return database;
    },
  };

  expect(() =>
    openDurableLedgerRuntime(
      ":memory:",
      () => new Date(NOW),
      {},
      recoveryHooks({
        materializeExpiredGrantPrompts: () => {
          throw new Error("injected boot failure");
        },
      }),
      dependencies,
    )
  ).toThrow(new DurableLedgerInvariantError("injected boot failure"));
  expect(closeArguments).toEqual([[false]]);
  expect(() => openedDatabase!.query("SELECT 1").get()).toThrow();
});

test("uses immediate isolation for the boot-generation transaction", () => {
  const transactionModes: string[] = [];
  const dependencies: DurableLedgerBootDependencies = {
    ...DURABLE_LEDGER_BOOT_DEPENDENCIES,
    openDatabase: (path) => {
      const database = new Database(path, { create: true, strict: true });
      const transaction = database.transaction.bind(database);
      database.transaction = ((callback: () => unknown) => {
        const nativeTransaction = transaction(callback);
        const wrapped = ((...args: unknown[]) =>
          Reflect.apply(nativeTransaction, nativeTransaction, args)) as typeof nativeTransaction;
        wrapped.immediate = (...args: unknown[]) => {
          transactionModes.push("immediate");
          return Reflect.apply(nativeTransaction.immediate, nativeTransaction, args);
        };
        wrapped.deferred = (...args: unknown[]) => {
          transactionModes.push("deferred");
          return Reflect.apply(nativeTransaction.deferred, nativeTransaction, args);
        };
        wrapped.exclusive = (...args: unknown[]) =>
          Reflect.apply(nativeTransaction.exclusive, nativeTransaction, args);
        return wrapped;
      }) as typeof database.transaction;
      return database;
    },
  };

  const runtime = openDurableLedgerRuntime(
    ":memory:",
    () => new Date(NOW),
    {},
    recoveryHooks(),
    dependencies,
  );
  runtime.close();
  runtime.database.close(false);

  expect(transactionModes.slice(-2)).toEqual(["immediate", "immediate"]);
});

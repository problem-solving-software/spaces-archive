import { Database } from "bun:sqlite";
import {
  allocateHarnessEnrollmentFlow,
  allocateHarnessWorkerGeneration,
  appendHarnessEnrollmentAudit,
  commitHarnessEnrollmentBeginResponse,
  commitHarnessEnrollmentCleanup,
  commitHarnessEnrollmentTerminalProjection,
  acknowledgeHarnessEnrollmentTerminal,
  prepareHarnessEnrollmentRecovery,
  recordHarnessEnrollmentCleanupReceipt,
  updateHarnessEnrollmentFlowPhase,
  type HarnessEnrollmentAllocation,
} from "./durable-harness-enrollment-journal.ts";
import {
  harnessEnrollmentActiveBinding,
  harnessEnrollmentRecoveryRequired,
  harnessEnrollmentReplay,
  harnessEnrollmentTerminalBinding,
} from "./durable-harness-enrollment-query.ts";
import { validateHarnessEnrollmentSchema } from "./durable-harness-enrollment-schema.ts";

export class DurableHarnessEnrollmentStore {
  readonly #database: Database;

  constructor(path: string) {
    this.#database = new Database(path, { create: false, strict: true });
    const version = (this.#database.query("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version;
    if (version !== 87) {
      this.#database.close(false);
      throw new Error(`harness enrollment store requires schema 87, received ${version}`);
    }
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    validateHarnessEnrollmentSchema(this.#database);
  }

  close(): void {
    this.#database.close(false);
  }

  allocateFlow(input: HarnessEnrollmentAllocation): { readonly generation: number } {
    return allocateHarnessEnrollmentFlow(this.#database, input);
  }

  allocateTransientGeneration(): number {
    return allocateHarnessWorkerGeneration(this.#database);
  }

  commitBeginResponse(input: Parameters<typeof commitHarnessEnrollmentBeginResponse>[1]): void {
    commitHarnessEnrollmentBeginResponse(this.#database, input);
  }

  recoveryRequired(): boolean {
    return harnessEnrollmentRecoveryRequired(this.#database);
  }

  prepareRecovery(updatedAtMilliseconds: number) {
    return prepareHarnessEnrollmentRecovery(this.#database, updatedAtMilliseconds);
  }

  commitCleanup(input: Parameters<typeof commitHarnessEnrollmentCleanup>[1]): void {
    commitHarnessEnrollmentCleanup(this.#database, input);
  }

  recordCleanupReceipt(input: Parameters<typeof recordHarnessEnrollmentCleanupReceipt>[1]): void {
    recordHarnessEnrollmentCleanupReceipt(this.#database, input);
  }

  commitTerminalProjection(input: Parameters<typeof commitHarnessEnrollmentTerminalProjection>[1]): void {
    commitHarnessEnrollmentTerminalProjection(this.#database, input);
  }

  acknowledgeTerminal(generation: number, updatedAtMilliseconds: number): void {
    acknowledgeHarnessEnrollmentTerminal(this.#database, generation, updatedAtMilliseconds);
  }

  replay(principalUid: string, method: string, idempotencyKey: string, request: Uint8Array) {
    return harnessEnrollmentReplay(this.#database, principalUid, method, idempotencyKey, request);
  }

  activeBinding() {
    return harnessEnrollmentActiveBinding(this.#database);
  }

  terminalBinding(harnessRef: string, authenticationRef: string) {
    return harnessEnrollmentTerminalBinding(this.#database, harnessRef, authenticationRef);
  }

  updateFlowPhase(input: Parameters<typeof updateHarnessEnrollmentFlowPhase>[1]): void {
    updateHarnessEnrollmentFlowPhase(this.#database, input);
  }

  appendAudit(input: Parameters<typeof appendHarnessEnrollmentAudit>[1]): void {
    appendHarnessEnrollmentAudit(this.#database, input);
  }
}

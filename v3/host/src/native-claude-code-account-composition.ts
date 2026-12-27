import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { NativeClaudeCodeAccountRuntime, type NativeClaudeCodeAccountRuntimeOptions } from "./native-claude-code-account-runtime.ts";
import type { NativeWorkerBridge } from "./native-host-worker-relay.ts";
import type { NativeHostEnrollmentTransport } from "./native-host-enrollment-bridge.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { encodeNativeHostWorkerAbsenceBody, equalBytes } from "./native-host-bridge-protocol.ts";

export type NativeClaudeCodeAccountConfiguration = Pick<NativeClaudeCodeAccountRuntimeOptions,
  "readinessSource" | "revalidateActivation">;

/** Construct only after the ledger is open; refresh only after execution recovery has settled. */
export function createNativeClaudeCodeAccountComposition(options: {
  readonly ledgerPath: string;
  readonly store?: DurableHarnessEnrollmentStore;
  readonly bridge: NativeWorkerBridge;
  readonly configuration: NativeClaudeCodeAccountConfiguration | undefined;
}) {
  const transport = options.bridge as NativeWorkerBridge & Partial<NativeHostEnrollmentTransport> & {
    readonly hasWorkerGenerationCustody?: boolean;
    observeWorkerExecutionFailure?: (listener: (operation: NativeHostBridgeOperation) => void) => () => void;
  };
  if (options.configuration === undefined || typeof transport.requestAsync !== "function" ||
      typeof transport.controlRequest !== "function" ||
      typeof transport.hasWorkerGenerationCustody !== "boolean" ||
      typeof transport.observeWorkerExecutionFailure !== "function") return undefined;
  const store = options.store ?? new DurableHarnessEnrollmentStore(options.ledgerPath);
  let runtime: NativeClaudeCodeAccountRuntime;
  try {
    runtime = new NativeClaudeCodeAccountRuntime({
      ...options.configuration,
      bridge: { requestAsync: (operation, body) => transport.requestAsync!(operation, body) },
      store,
      // recoveryRequired includes active enrollment as well as retained cleanup states.
      hasGenerationCustody: () => transport.hasWorkerGenerationCustody !== false ||
        store.recoveryRequired(),
      settleFailedProbe: async (generation) => {
        const proof = encodeNativeHostWorkerAbsenceBody(generation);
        const response = await transport.controlRequest!(NativeHostBridgeOperation.WORKER_PROVE_ABSENCE, proof);
        if (!equalBytes(response, proof)) throw new Error("Claude probe absence is unproven");
      },
    });
  } catch (error) {
    if (options.store === undefined) store.close();
    throw error;
  }
  // The pinned CLI has no verified typed auth error. Any failed Claude exchange withdraws
  // readiness conservatively, without claiming that its cause was authentication.
  const unsubscribeFailure = transport.observeWorkerExecutionFailure((operation) => {
    if (operation === NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE) runtime.invalidate();
  });
  let closed = false;
  return {
    runtime,
    close() {
      if (closed) return;
      closed = true;
      runtime.stop();
      unsubscribeFailure();
      if (options.store === undefined) store.close();
    },
  };
}

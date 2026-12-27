import type {
  CodexWorkerControl,
  CodexWorkerPollResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { validatePollResult } from "./codex-enrollment-validation.ts";

type TerminalState = "COMPLETED" | "CANCELLED" | "EXPIRED" | "FAILED";
export type HarnessEnrollmentRecoveryControl = Pick<CodexWorkerControl, "cancel" | "poll">;

function terminalResult(
  value: unknown,
  generation: number,
  authenticationRef: string,
): (CodexWorkerPollResult & { readonly state: TerminalState; readonly reaped: true }) | undefined {
  try {
    const result = validatePollResult(value);
    return result.generation === generation && result.authenticationRef === authenticationRef &&
        result.reaped && ["COMPLETED", "CANCELLED", "EXPIRED", "FAILED"].includes(result.state)
      ? result as CodexWorkerPollResult & { readonly state: TerminalState; readonly reaped: true }
      : undefined;
  } catch {
    return undefined;
  }
}

function sameTerminal(left: CodexWorkerPollResult, right: CodexWorkerPollResult): boolean {
  return left.generation === right.generation &&
    left.authenticationRef === right.authenticationRef && left.state === right.state &&
    left.reaped === right.reaped && left.accountPresent === right.accountPresent &&
    left.accountDisplayName === right.accountDisplayName &&
    left.failureReason === right.failureReason;
}

export async function recoverHarnessEnrollments(
  store: DurableHarnessEnrollmentStore,
  worker: HarnessEnrollmentRecoveryControl,
  now: () => number,
): Promise<number> {
  const obligations = store.prepareRecovery(now());
  for (const obligation of obligations) {
    const authenticationRef = obligation.authenticationRef;
    if (obligation.acknowledgeTerminal) {
      if (authenticationRef === undefined) throw new Error("terminal enrollment reference is missing");
      const acknowledged = await worker.poll({
        generation: obligation.generation,
        authenticationRef,
        acknowledgeTerminal: true,
      });
      const terminalAcknowledgement = terminalResult(
        acknowledged,
        obligation.generation,
        authenticationRef,
      );
      if (terminalAcknowledgement === undefined) {
        throw new Error("terminal enrollment acknowledgement is invalid");
      }
      if (terminalAcknowledgement.state !== obligation.terminalState ||
        terminalAcknowledgement.accountPresent !== obligation.accountPresent ||
        terminalAcknowledgement.accountDisplayName !== obligation.accountDisplayName ||
        terminalAcknowledgement.failureReason !== obligation.failureReason) {
        throw new Error("terminal enrollment acknowledgement conflicts with durable truth");
      }
      store.acknowledgeTerminal(obligation.generation, now());
      continue;
    }
    if (!obligation.cleanupRecorded) {
      const reaped = await worker.cancel({
        generation: obligation.generation,
        ...(authenticationRef === undefined ? {} : { authenticationRef }),
      });
      if (!reaped.reaped || reaped.generation !== obligation.generation ||
        reaped.authenticationRef !== authenticationRef) {
        throw new Error("enrollment cleanup result is invalid");
      }
      store.recordCleanupReceipt({
        generation: obligation.generation,
        ...(authenticationRef === undefined ? {} : { authenticationRef }),
        reasonRef: "restart",
        recordedAtMilliseconds: now(),
      });
    }
    if (authenticationRef === undefined) {
      store.commitCleanup({
        generation: obligation.generation,
        terminalState: "CANCELLED",
        updatedAtMilliseconds: now(),
      });
      continue;
    }
    const polled = await worker.poll({
      generation: obligation.generation,
      authenticationRef,
      acknowledgeTerminal: false,
    });
    const terminal = terminalResult(polled, obligation.generation, authenticationRef);
    if (terminal === undefined) {
      throw new Error("enrollment terminal result is invalid");
    }
    store.commitTerminalProjection({
      generation: obligation.generation,
      terminalState: terminal.state,
      accountPresent: terminal.accountPresent,
      ...(terminal.accountDisplayName === undefined ? {} : { accountDisplayName: terminal.accountDisplayName }),
      ...(terminal.failureReason === undefined ? {} : { failureReasonRef: terminal.failureReason }),
      updatedAtMilliseconds: now(),
    });
    const acknowledged = await worker.poll({
      generation: obligation.generation,
      authenticationRef,
      acknowledgeTerminal: true,
    });
    const terminalAcknowledgement = terminalResult(
      acknowledged,
      obligation.generation,
      authenticationRef,
    );
    if (terminalAcknowledgement === undefined ||
      !sameTerminal(terminal, terminalAcknowledgement)) {
      throw new Error("enrollment terminal acknowledgement conflicts");
    }
    store.acknowledgeTerminal(obligation.generation, now());
  }
  return obligations.length;
}

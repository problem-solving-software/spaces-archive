import type {
  DurableGrantExpiryResult,
  DurableGrantRevocationResult,
} from "./durable-space-ledger.ts";
import type { HostGrantRevocationController } from "./hrouter-group1.ts";

export interface HarnessEnrollmentLifecycleRuntime {
  adoptGoverningGrantCutoff(grantUid: string): void;
  handleGoverningGrantRevoked(grantUid: string): Promise<boolean>;
  handleGoverningGrantExpired(grantUid: string): Promise<boolean>;
  expireDueFlow(): Promise<boolean>;
  nextExpiryDeadlineMilliseconds(): number | undefined;
}

export class HarnessEnrollmentLifecycleDelegate {
  constructor(readonly runtime: HarnessEnrollmentLifecycleRuntime) {}

  adoptGrantRevocation(result: DurableGrantRevocationResult): void {
    if (result.precedingExpiry !== undefined) this.adoptGrantExpiry(result.precedingExpiry);
    const grantUid = result.response.grant?.grantUid;
    if (grantUid !== undefined) this.runtime.adoptGoverningGrantCutoff(grantUid);
  }

  adoptGrantExpiry(result: DurableGrantExpiryResult): void {
    for (const grantUid of result.expiredGrantUids) {
      this.runtime.adoptGoverningGrantCutoff(grantUid);
    }
  }

  async deliverGrantRevocation(result: DurableGrantRevocationResult): Promise<void> {
    if (result.precedingExpiry !== undefined) {
      await this.deliverGrantExpiry(result.precedingExpiry);
    }
    const grantUid = result.response.grant?.grantUid;
    if (grantUid !== undefined) await this.runtime.handleGoverningGrantRevoked(grantUid);
  }

  async deliverGrantExpiry(result: DurableGrantExpiryResult): Promise<void> {
    for (const grantUid of result.expiredGrantUids) {
      await this.runtime.handleGoverningGrantExpired(grantUid);
    }
  }

  nextDeadlineMilliseconds(): number | undefined {
    return this.runtime.nextExpiryDeadlineMilliseconds();
  }

  expireDueFlow(): Promise<boolean> {
    return this.runtime.expireDueFlow();
  }
}

async function deliverTogether(
  base: () => Promise<readonly PromiseSettledResult<unknown>[]>,
  harness: () => Promise<void>,
): Promise<readonly PromiseSettledResult<unknown>[]> {
  const [baseResult, harnessResult] = await Promise.allSettled([base(), harness()]);
  return [
    ...(baseResult.status === "fulfilled" ? baseResult.value : [baseResult]),
    harnessResult,
  ];
}

export function composeHarnessGrantLifecycle(
  controller: HostGrantRevocationController,
  runtime: HarnessEnrollmentLifecycleRuntime,
): HostGrantRevocationController {
  const lifecycle = new HarnessEnrollmentLifecycleDelegate(runtime);
  return {
    revokeGrant: (request, actor) => controller.revokeGrant(request, actor),
    adoptGrantRevocation: (result) => {
      controller.adoptGrantRevocation(result);
      lifecycle.adoptGrantRevocation(result);
    },
    adoptGrantExpiry: (result) => {
      controller.adoptGrantExpiry(result);
      lifecycle.adoptGrantExpiry(result);
    },
    deliverGrantRevocation: (result) => deliverTogether(
      () => controller.deliverGrantRevocation(result),
      () => lifecycle.deliverGrantRevocation(result),
    ),
    deliverGrantExpiry: (result) => deliverTogether(
      () => controller.deliverGrantExpiry(result),
      () => lifecycle.deliverGrantExpiry(result),
    ),
  };
}

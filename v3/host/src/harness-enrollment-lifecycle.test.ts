import { expect, test } from "bun:test";

import type {
  DurableGrantExpiryResult,
  DurableGrantRevocationResult,
} from "./durable-space-ledger.ts";
import {
  HarnessEnrollmentLifecycleDelegate,
  composeHarnessGrantLifecycle,
} from "./harness-enrollment-lifecycle.ts";

test("Grant revoke and expiry transitions drive the system-owned Harness cutoff hooks", async () => {
  const revoked: string[] = [];
  const expired: string[] = [];
  const runtime = {
    adoptGoverningGrantCutoff: () => {},
    handleGoverningGrantRevoked: async (grantUid: string) => {
      revoked.push(grantUid);
      return true;
    },
    handleGoverningGrantExpired: async (grantUid: string) => {
      expired.push(grantUid);
      return true;
    },
    expireDueFlow: async () => true,
    nextExpiryDeadlineMilliseconds: () => 42_000,
  };
  const lifecycle = new HarnessEnrollmentLifecycleDelegate(runtime);
  await lifecycle.deliverGrantRevocation({
    response: { grant: { grantUid: "grt_0198f500-0000-7000-8000-000000000001" } },
    precedingExpiry: {
      expiredGrantUids: ["grt_0198f500-0000-7000-8000-000000000002"],
    },
  } as unknown as DurableGrantRevocationResult);
  await lifecycle.deliverGrantExpiry({
    expiredGrantUids: ["grt_0198f500-0000-7000-8000-000000000003"],
  } as unknown as DurableGrantExpiryResult);
  expect(revoked).toEqual(["grt_0198f500-0000-7000-8000-000000000001"]);
  expect(expired).toEqual([
    "grt_0198f500-0000-7000-8000-000000000002",
    "grt_0198f500-0000-7000-8000-000000000003",
  ]);
  expect(lifecycle.nextDeadlineMilliseconds()).toBe(42_000);
  await expect(lifecycle.expireDueFlow()).resolves.toBe(true);
});

test("Grant router lifecycle controller composition delivers Harness cutoffs", async () => {
  const delivered: string[] = [];
  const baseController = {
    revokeGrant: () => ({
      response: { grant: { grantUid: "grt_0198f500-0000-7000-8000-000000000010" } },
    }),
    adoptGrantRevocation: () => {},
    adoptGrantExpiry: () => {},
    deliverGrantRevocation: async () => {
      delivered.push("base-revoke");
      return [];
    },
    deliverGrantExpiry: async () => {
      delivered.push("base-expiry");
      return [];
    },
  };
  const runtime = {
    adoptGoverningGrantCutoff: () => {},
    handleGoverningGrantRevoked: async () => {
      delivered.push("harness-revoke");
      return true;
    },
    handleGoverningGrantExpired: async () => {
      delivered.push("harness-expiry");
      return true;
    },
    expireDueFlow: async () => false,
    nextExpiryDeadlineMilliseconds: () => undefined,
  };
  const composed = composeHarnessGrantLifecycle(baseController as never, runtime);
  await composed.deliverGrantRevocation({
    response: { grant: { grantUid: "grt_0198f500-0000-7000-8000-000000000010" } },
  } as unknown as DurableGrantRevocationResult);
  await composed.deliverGrantExpiry({
    expiredGrantUids: ["grt_0198f500-0000-7000-8000-000000000011"],
  } as unknown as DurableGrantExpiryResult);
  expect(delivered).toEqual([
    "base-revoke", "harness-revoke", "base-expiry", "harness-expiry",
  ]);
});

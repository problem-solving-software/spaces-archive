import { expect, test } from "bun:test";
import { ExecutionLeaseState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  bindNativeIntelligenceAccountingCapSiblingDelivery,
} from "./native-intelligence-composition.ts";
import { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";

test("production Intelligence delivery binds the exact Worker coordinator entry", () => {
  let installed:
    | ((executionLeaseUid: string, priorLeaseState: ExecutionLeaseState) => void)
    | undefined;
  const repository = {
    setIntelligenceAccountingCapSiblingDelivery(
      delivery: (
        executionLeaseUid: string,
        priorLeaseState: ExecutionLeaseState,
      ) => void,
    ) {
      installed = delivery;
    },
  };
  const coordinator = {
    coordinatesRepository: (candidate: unknown) => candidate === repository,
    deliverAccountingCapSiblingSuspension: (
      _targetUid: string,
      _targetLane: ExecutionLeaseState | "intelligence",
      _reasonRef?: "accounting_cap_exceeded" | "budget_replanned",
    ) => {},
    setIntelligenceCancellationDelivery: () => {},
  };

  const bound = bindNativeIntelligenceAccountingCapSiblingDelivery(
    repository as never,
    coordinator as never,
  );

  expect(bound).toBe(coordinator.deliverAccountingCapSiblingSuspension);
  expect(installed).toBe(coordinator.deliverAccountingCapSiblingSuspension);
});

test("production Intelligence delivery rejects a coordinator for another ledger", () => {
  const repository = {
    setIntelligenceAccountingCapSiblingDelivery: () => {},
  };
  const coordinator = {
    coordinatesRepository: () => false,
    deliverAccountingCapSiblingSuspension: () => {},
    setIntelligenceCancellationDelivery: () => {},
  };

  expect(() => bindNativeIntelligenceAccountingCapSiblingDelivery(
    repository as never,
    coordinator as never,
  )).toThrow("Intelligence delivery coordinator owns another repository");
});

test("production Intelligence delivery ignores an absent runner after a durable fence", () => {
  let cancel:
    | ((turnUid: string, reasonRef: "accounting_cap_exceeded" | "budget_replanned") => void)
    | undefined;
  const repository = {
    setIntelligenceAccountingCapSiblingDelivery: () => {},
  };
  bindNativeIntelligenceAccountingCapSiblingDelivery(
    repository as never,
    {
      coordinatesRepository: () => true,
      deliverAccountingCapSiblingSuspension: () => {},
      setIntelligenceCancellationDelivery: (delivery: typeof cancel) => {
        cancel = delivery;
      },
    } as never,
    new Map(),
  );

  expect(() => cancel!("trn_already_fenced", "accounting_cap_exceeded"))
    .not.toThrow();
});

test("the coordinator cancellation delivery interrupts the registered FM runner", async () => {
  let cancel:
    | ((turnUid: string, reasonRef: "accounting_cap_exceeded" | "budget_replanned") => void)
    | undefined;
  let failedReason: string | undefined;
  let resolvePrompt!: () => void;
  const runner = new HostedIntelligenceTurnRunner({
    bridge: {
      prompt: () => new Promise((resolve) => {
        resolvePrompt = () => resolve({ outcome: "INTERNAL" });
      }),
    },
    ledger: {
      started: () => {},
      part: () => {},
      completed: () => {},
      failed: (reason) => { failedReason = reason; },
    },
  });
  const running = runner.run({
    turnUid: "trn_delivery",
    modelRef: "apple.default",
    prompt: "hello",
  });
  const repository = {
    setIntelligenceAccountingCapSiblingDelivery: () => {},
  };
  bindNativeIntelligenceAccountingCapSiblingDelivery(
    repository as never,
    {
      coordinatesRepository: () => true,
      deliverAccountingCapSiblingSuspension: () => {},
      setIntelligenceCancellationDelivery: (delivery: (
        turnUid: string,
        reasonRef: "accounting_cap_exceeded" | "budget_replanned",
      ) => void) => { cancel = delivery; },
    } as never,
    new Map([["trn_delivery", runner]]),
  );
  cancel!("trn_delivery", "budget_replanned");
  expect(failedReason).toBe("budget_replanned");
  resolvePrompt();
  await running;
});

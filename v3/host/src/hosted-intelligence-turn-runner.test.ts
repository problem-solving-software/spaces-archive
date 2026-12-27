import { expect, test } from "bun:test";
import { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";

test("commits one part and terminal usage only when the bridge reports it", async () => {
  const events: string[] = [];
  const runner = new HostedIntelligenceTurnRunner({
    bridge: { prompt: async () => ({ outcome: "COMPLETED", text: "answer", inputTokens: 2n, outputTokens: 3n }) },
    ledger: { started: () => events.push("started"), part: (text) => events.push(`part:${text}`), completed: (usage) => events.push(`completed:${usage?.inputTokens ?? "absent"}`), failed: () => events.push("failed") },
  });
  await runner.run({ turnUid: "trn_1", modelRef: "apple.default", prompt: "question" });
  expect(events).toEqual(["started", "part:answer", "completed:2"]);
});

test("suppresses a late reply after interruption and fails in-flight work on restart", async () => {
  let resolve!: (value: { outcome: "COMPLETED"; text: string }) => void;
  const events: string[] = [];
  const runner = new HostedIntelligenceTurnRunner({ bridge: { prompt: () => new Promise((r) => { resolve = r; }) }, ledger: { started: () => events.push("started"), part: () => events.push("part"), completed: () => events.push("completed"), failed: (reason) => events.push(`failed:${reason}`) } });
  const pending = runner.run({ turnUid: "trn_2", modelRef: "apple.default", prompt: "question" });
  runner.restart();
  resolve({ outcome: "COMPLETED", text: "late" });
  await pending;
  expect(events).toEqual(["started", "failed:restart"]);
});

test("interrupt cancels a running Intelligence turn before its reply", async () => {
  let resolve!: (value: { outcome: "COMPLETED"; text: string }) => void;
  const events: string[] = [];
  const runner = new HostedIntelligenceTurnRunner({
    bridge: { prompt: () => new Promise((r) => { resolve = r; }) },
    ledger: { started: () => events.push("started"), part: () => events.push("part"), completed: () => events.push("completed"), failed: (reason) => events.push(`failed:${reason}`) },
  });
  const pending = runner.run({ turnUid: "trn_cancel", modelRef: "apple.default", prompt: "question" });
  runner.interrupt();
  resolve({ outcome: "COMPLETED", text: "late" });
  await pending;
  expect(events).toEqual(["started", "failed:interrupted"]);
});

import { expect, test } from "bun:test";
import { ObservationEvidenceKind as E } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import type { ObservationSubmissionReceipt } from "./observation-submission-protocol.ts";
import { CodexAppServerObserver } from "./codex-app-server-observer.ts";
import { codexObservationKey } from "./codex-app-server-observer-normalize.ts";
import { eventually, fixtureThread, observerFixture } from "./fixtures/codex-app-server-observer-fixture.ts";

const initialize = { userAgent: "fixture", codexHome: "/fixture", platformFamily: "unix", platformOs: "macos" };
const sourceUid = "obr_00000000000070008000000000000000";
function responder(message: Record<string, unknown>, send: (value: unknown) => void) {
  if (message.method === "initialize") send({ id: message.id, result: initialize });
  if (message.method === "thread/loaded/list") send({ id: message.id, result: { data: ["thread-a"] } });
  if (message.method === "thread/list") send({ id: message.id, result: { data: [fixtureThread()] } });
}

test("happy sweep then notification stream emits exact receipts and keys; unknown notifications ignored", async () => {
  const fixture = await observerFixture(responder);
  const receipts: ObservationSubmissionReceipt[] = [];
  const states: string[] = [];
  const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt: receipt => { receipts.push(receipt); }, onState: state => { states.push(state); } });
  try {
    await observer.start();
    expect(fixture.messages.map(message => message.method)).toEqual(["initialize", "initialized", "thread/loaded/list", "thread/list"]);
    expect(states).toEqual(["connecting", "connected"]);
    expect(receipts[0]).toEqual({ sourceUid, providerRef: "codex", providerSessionRef: "thread-a", evidenceKind: E.RESPONSE_STOPPED, reportedLaunchClassification: 2, idempotencyKey: codexObservationKey(["thread-a", "5", "2"]) });
    fixture.send({ method: "unknown/future", params: { thread: fixtureThread("thread-a", { source: "exec" }) } });
    fixture.send({ method: "thread/started", params: { thread: fixtureThread() } });
    fixture.send({ method: "turn/started", params: { threadId: "thread-a", turn: { id: "turn-a", status: "inProgress", items: [] } } });
    fixture.send({ method: "thread/status/changed", params: { threadId: "thread-a", status: { type: "active", activeFlags: ["waitingOnApproval"] } } });
    fixture.send({ method: "item/started", params: { threadId: "thread-a", turnId: "turn-a", startedAtMs: 1, item: { type: "agentMessage", id: "item-a", text: "", questions: [{ title: "Choose" }] } } });
    fixture.send({ method: "item/completed", params: { threadId: "thread-a", turnId: "turn-a", completedAtMs: 2, item: { type: "contextCompaction", id: "item-b" } } });
    fixture.send({ method: "thread/queue/changed", params: { threadId: "thread-a" } });
    fixture.send({ method: "turn/completed", params: { threadId: "thread-a", turn: { id: "turn-a", status: "completed", items: [] } } });
    fixture.send({ method: "thread/closed", params: { threadId: "thread-a" } });
    fixture.send({ method: "thread/archived", params: { threadId: "thread-a" } });
    await eventually(() => receipts.length === 8);
    expect(receipts.map(receipt => receipt.evidenceKind)).toEqual([5, 1, 2, 3, 3, 5, 6, 6]);
    expect(receipts[1]?.idempotencyKey).toBe(codexObservationKey(["thread-a", "1", "epoch", "1"]));
    expect(receipts[2]?.idempotencyKey).toBe(codexObservationKey(["thread-a", "2", "turn-a"]));
    expect(receipts[4]?.idempotencyKey).toBe(codexObservationKey(["thread-a", "3", "item-a"]));
    expect(receipts.every(receipt => receipt.reportedLaunchClassification === 2)).toBe(true);
    observer.stop();
    await eventually(() => fixture.closeCount === 1);
    expect(states.at(-1)).toBe("disconnected");
  } finally { observer.dispose(); await fixture.dispose(); }
});

test("reconnect fresh sweep keeps identical keys and initializes each connection once", async () => {
  const fixture = await observerFixture(responder);
  const keys: string[] = [];
  try {
    for (const connectionEpoch of ["first", "second"]) {
      const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch, onReceipt: receipt => { keys.push(receipt.idempotencyKey); } });
      await observer.start(); observer.dispose();
    }
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(fixture.messages.filter(message => message.method === "initialize")).toHaveLength(2);
  } finally { await fixture.dispose(); }
});

test("repeated cursor and malformed page fail typed; fifth page is never requested", async () => {
  for (const mode of ["repeat", "malformed", "overflow"]) {
    let pages = 0;
    const fixture = await observerFixture((message, send) => {
      if (message.method !== "thread/list") return responder(message, send);
      pages++;
      send({ id: message.id, result: mode === "malformed" ? { data: "bad" } : { data: [], nextCursor: mode === "repeat" ? "same" : String(pages) } });
    });
    const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt() {} });
    try {
      await expect(observer.start()).rejects.toMatchObject({ code: mode === "repeat" ? "CODEX_OBSERVATION_REPEATED_CURSOR" : mode === "overflow" ? "CODEX_OBSERVATION_PAGE_LIMIT" : "HARNESS_PROTOCOL_MALFORMED" });
      expect(pages).toBe(mode === "repeat" ? 2 : mode === "overflow" ? 4 : 1);
    } finally { observer.dispose(); await fixture.dispose(); }
  }
});

test("loaded liveness excludes stored records; missing loaded thread gets bounded read; subagents drop", async () => {
  const receipts: ObservationSubmissionReceipt[] = [];
  const fixture = await observerFixture((message, send) => {
    if (message.method === "thread/loaded/list") send({ id: message.id, result: { data: ["missing", "sub"] } });
    else if (message.method === "thread/list") send({ id: message.id, result: { data: [fixtureThread("stored"), fixtureThread("sub", { source: { subAgent: "review" } })] } });
    else if (message.method === "thread/read") send({ id: message.id, result: { thread: fixtureThread("missing") } });
    else responder(message, send);
  });
  const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", cwd: "/fixture", sourceKinds: ["cli"], onReceipt: receipt => { receipts.push(receipt); } });
  try {
    await observer.start();
    expect(receipts.map(receipt => receipt.providerSessionRef)).toEqual(["missing"]);
    expect(fixture.messages.filter(message => message.method === "thread/read")).toHaveLength(1);
    expect(fixture.messages.find(message => message.method === "thread/list")?.params).toMatchObject({ archived: false, limit: 50, cwd: "/fixture", sourceKinds: ["cli"] });
  } finally { observer.dispose(); await fixture.dispose(); }
});

test("stop during sweep closes socket and emits no late receipts", async () => {
  const fixture = await observerFixture((message, send) => { if (message.method !== "thread/list") responder(message, send); });
  const receipts: unknown[] = [];
  const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt: receipt => { receipts.push(receipt); } });
  try {
    const started = observer.start().catch(error => error);
    await eventually(() => fixture.messages.some(message => message.method === "thread/list"));
    observer.stop();
    expect(await started).toMatchObject({ code: "CODEX_OBSERVATION_TRANSPORT_CLOSED" });
    await eventually(() => fixture.closeCount === 1);
    expect(receipts).toHaveLength(0);
  } finally { observer.dispose(); await fixture.dispose(); }
});

test("malformed known notification fails closed and unavailable socket reports unavailable", async () => {
  const fixture = await observerFixture(responder);
  const states: string[] = [];
  const errors: string[] = [];
  const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt() {}, onState(state, error) { states.push(state); if (error) errors.push(error.code); } });
  try {
    await observer.start();
    fixture.send({ method: "item/started", params: { threadId: "thread-a", turnId: "t", startedAtMs: 1, item: { type: "future", id: "i" } } });
    await eventually(() => states.at(-1) === "disconnected");
    expect(errors).toEqual(["HARNESS_PROTOCOL_MALFORMED"]);
  } finally { observer.dispose(); await fixture.dispose(); }
  const unavailable = new CodexAppServerObserver({ endpoint: "unix://relative", sourceUid, connectionEpoch: "epoch", onReceipt() {}, onState: state => { states.push(state); } });
  await expect(unavailable.start()).rejects.toMatchObject({ code: "CODEX_OBSERVATION_SOCKET_UNSAFE" });
  expect(states.at(-1)).toBe("unavailable");
});

test("loaded pages are bounded before any thread listing and malformed loaded ids fail closed", async () => {
  for (const malformed of [true, false]) {
    let pages = 0;
    const fixture = await observerFixture((message, send) => {
      if (message.method !== "thread/loaded/list") return responder(message, send);
      pages++;
      send({ id: message.id, result: { data: malformed ? [42] : [], nextCursor: String(pages) } });
    });
    const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt() {} });
    try {
      await expect(observer.start()).rejects.toMatchObject({ code: malformed ? "HARNESS_PROTOCOL_MALFORMED" : "CODEX_OBSERVATION_PAGE_LIMIT" });
      expect(pages).toBe(malformed ? 1 : 4);
      expect(fixture.messages.some(message => message.method === "thread/list")).toBe(false);
    } finally { observer.dispose(); await fixture.dispose(); }
  }
});

test("notifications during sweep drain afterward and sub-agent notifications stay excluded", async () => {
  const receipts: ObservationSubmissionReceipt[] = [];
  const fixture = await observerFixture((message, send) => {
    if (message.method !== "thread/list") return responder(message, send);
    send({ method: "turn/started", params: { threadId: "thread-a", turn: { id: "turn-a", status: "inProgress", items: [] } } });
    send({ id: message.id, result: { data: [fixtureThread(), fixtureThread("sub", { source: { subAgent: "compact" } })] } });
  });
  const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt: receipt => { receipts.push(receipt); } });
  try {
    await observer.start();
    expect(receipts.map(receipt => receipt.evidenceKind)).toEqual([5, 2]);
    fixture.send({ method: "thread/status/changed", params: { threadId: "sub", status: { type: "active", activeFlags: ["waitingOnUserInput"] } } });
    fixture.send({ method: "thread/closed", params: { threadId: "thread-a" } });
    await eventually(() => receipts.length === 3);
    expect(receipts.map(receipt => receipt.providerSessionRef)).toEqual(["thread-a", "thread-a", "thread-a"]);
  } finally { observer.dispose(); await fixture.dispose(); }
});

test("oversize pages and mismatched thread-read identity fail closed", async () => {
  for (const oversized of [true, false]) {
    const fixture = await observerFixture((message, send) => {
      if (message.method === "thread/list") send({ id: message.id, result: { data: oversized ? Array.from({ length: 51 }, () => fixtureThread()) : [] } });
      else if (message.method === "thread/read") send({ id: message.id, result: { thread: fixtureThread("wrong") } });
      else responder(message, send);
    });
    const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt() {} });
    try { await expect(observer.start()).rejects.toMatchObject({ code: "HARNESS_PROTOCOL_MALFORMED" }); }
    finally { observer.dispose(); await fixture.dispose(); }
  }
});

test("known queue/item notifications validate without generating ordinary item receipts", async () => {
  const receipts: ObservationSubmissionReceipt[] = [];
  const fixture = await observerFixture(responder);
  const observer = new CodexAppServerObserver({ endpoint: fixture.endpoint, sourceUid, connectionEpoch: "epoch", onReceipt: receipt => { receipts.push(receipt); } });
  try {
    await observer.start();
    for (const method of ["item/started", "item/completed"]) fixture.send({ method, params: { threadId: "thread-a", turnId: "t", startedAtMs: 1, completedAtMs: 2, item: { type: "agentMessage", id: "i", text: "fixture" } } });
    fixture.send({ method: "thread/queue/changed", params: { threadId: "thread-a" } });
    fixture.send({ method: "thread/status/changed", params: { threadId: "thread-a", status: { type: "notLoaded" } } });
    fixture.send({ method: "thread/status/changed", params: { threadId: "thread-a", status: { type: "systemError" } } });
    fixture.send({ method: "thread/closed", params: { threadId: "thread-a" } });
    await eventually(() => receipts.length === 2);
    expect(receipts.map(receipt => receipt.evidenceKind)).toEqual([5, 6]);
  } finally { observer.dispose(); await fixture.dispose(); }
});

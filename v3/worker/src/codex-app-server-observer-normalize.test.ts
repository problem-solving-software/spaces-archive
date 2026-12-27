import { expect, test } from "bun:test";
import { ObservationEvidenceKind as E, ReportedLaunchClassification as C } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";
import { classifyCodexSource, codexStatusEvidence, codexObservationKey, normalizeCodexThread } from "./codex-app-server-observer-normalize.ts";
import { fixtureThread } from "./fixtures/codex-app-server-observer-fixture.ts";

test("full source mapping uses source only and drops sub-agent rows", () => {
  for (const [source, expected] of [["cli", C.INTERACTIVE_SURFACE], ["vscode", C.INTERACTIVE_SURFACE], ["exec", C.AUTOMATION], ["appServer", C.UNKNOWN], ["unknown", C.UNKNOWN], [{ custom: "surface" }, C.UNKNOWN], [{ subAgent: "review" }, null]] as const) {
    expect(classifyCodexSource(source)).toBe(expected);
    const row = normalizeCodexThread(fixtureThread("a", { source, threadSource: "cli", cwd: "/interactive" }));
    expect(row?.reportedLaunchClassification ?? null).toBe(expected);
  }
});

test("status mapping includes both active flags and rejects unknown kinds", () => {
  for (const [status, expected] of [[{ type: "idle" }, E.RESPONSE_STOPPED], [{ type: "notLoaded" }, null], [{ type: "systemError" }, null], [{ type: "active", activeFlags: [] }, E.INPUT_SUBMITTED], [{ type: "active", activeFlags: ["waitingOnApproval"] }, E.PERMISSION_REQUESTED], [{ type: "active", activeFlags: ["waitingOnUserInput"] }, E.PERMISSION_REQUESTED], [{ type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] }, E.PERMISSION_REQUESTED]] as const) {
    expect(codexStatusEvidence(status)).toBe(expected);
  }
  for (const status of [{ type: "future" }, { type: "active" }, { type: "active", activeFlags: ["future"] }]) expect(() => codexStatusEvidence(status)).toThrow(WorkerRuntimeError);
});

test("session refs are verbatim, bounded UTF-8 and dropped with typed reason", () => {
  expect(normalizeCodexThread(fixtureThread(" x "))?.providerSessionRef).toBe(" x ");
  for (const id of ["", "x".repeat(1025), "\u0085", "\ud800"]) {
    const reasons: WorkerRuntimeError[] = [];
    expect(normalizeCodexThread(fixtureThread(id), error => reasons.push(error))).toBeNull();
    expect(reasons[0]).toBeInstanceOf(WorkerRuntimeError);
    expect(reasons[0]?.code).toBe("CODEX_OBSERVATION_SESSION_REF_INVALID");
  }
  expect(normalizeCodexThread(fixtureThread("é".repeat(512)))).not.toBeNull();
});

test("keys hash length-prefixed tuples with stable printable 32 hex characters", () => {
  expect(codexObservationKey(["ab", "c"])).not.toBe(codexObservationKey(["a", "bc"]));
  expect(codexObservationKey(["a", "2", "3"])).toMatch(/^[a-f0-9]{32}$/);
  expect(codexObservationKey(["a", "2", "3"])).toBe(codexObservationKey(["a", "2", "3"]));
});

export type CoverageResult = "pass" | "finding" | "gap";

export interface CoordinationCoverageRow {
  readonly checklistId: string;
  readonly caseRef: string;
  readonly fake: CoverageResult;
  readonly real: CoverageResult;
  readonly note: string;
}

const fakePasses = new Set([
  "06-C7", "10-U14",
]);
const realPasses = new Set([
  "06-C7", "10-U14",
]);

function scopedRow(checklistId: string, finding: string): CoordinationCoverageRow {
  const fakePass = fakePasses.has(checklistId);
  const realPass = realPasses.has(checklistId);
  return {
    checklistId,
    caseRef: `conformance/ts/scoped-coordination-conformance.ts:${checklistId}`,
    fake: fakePass ? "pass" : "finding",
    real: realPass ? "pass" : "finding",
    note: fakePass && realPass
      ? "the same setup, mutation, and assertion sequence runs through generated Request/Response frames against FakeHost and DurableHostRouter"
      : `FINDING: ${finding}`,
  };
}

const askFindingById: Readonly<Record<string, string>> = {
  "06-C1": "Space-ledger event order requires stream subscription; Request/Response frames expose Ask state but not ledger replay",
  "06-C2": "AnswerAsk requires a different admitted human participant, but SpaceService exposes a read-only roster",
  "06-C3": "AnswerAsk requires a different admitted human participant, but SpaceService exposes a read-only roster",
  "06-C4": "AnswerAsk requires a different admitted human participant, but SpaceService exposes a read-only roster",
  "06-C5": "AnswerAsk requires a different admitted human participant, but SpaceService exposes a read-only roster",
  "06-C6": "public frames cannot control the Host clock or trigger the expiry sweep",
  "06-C8": "snapshot splice requires lossless stream subscription after ListAsks",
  "06-C9": "attention truth is exposed by a snapshot stream, not a Request/Response read method",
  "06-C10": "attention truth is exposed by a snapshot stream, not a Request/Response read method",
  "06-C11": "the endpoint abstraction cannot disconnect/reconnect a session while preserving its durable state",
  "06-C12": "schema-shape inspection is a client/generated-contract assertion and causes no endpoint behavior",
  "06-C13": "push delivery and cursor suppression are outside Host Request/Response methods",
  "06-C14": "pending-cap frames pass, but the row also requires attention omission counts exposed only by the snapshot stream",
  "06-C15": "the endpoint abstraction cannot restart the Host while preserving its durable state",
  "06-C16": "public frames cannot construct a second principal with different Space visibility",
  "06-C17": "public frames cannot mint the required user-presence proof and secure approval context",
  "06-C18": "public frames cannot mint the required user-presence proof and secure approval context",
};

const budgetFindingById: Readonly<Record<string, string>> = {
  "10-U1": "schema-shape inspection is a client/generated-contract assertion and causes no endpoint behavior",
  "10-U2": "overlapping token-cap frames pass, but public frames cannot admit an alternate participant needed to exercise every AND selector",
  "10-U3": "public frames cannot control the trusted Host clock to prove exact window boundaries",
  "10-U4": "public frames cannot admit the hosted-agent target required to create admission-racing Dispatches",
  "10-U5": "public frames cannot admit the hosted-agent target required to create a budget-blocked Dispatch",
  "10-U6": "public frames cannot admit the hosted-agent target required to create and answer a budget override",
  "10-U7": "ReportUsage requires a Host-minted Worker ExecutionLease unavailable to public clients",
  "10-U8": "terminal ReportUsage requires a Host-minted Worker ExecutionLease and crash injection",
  "10-U9": "provider reconciliation requires Worker/provider authority unavailable to public clients",
  "10-U10": "unpriced admission requires a hosted-agent Dispatch target unavailable through public frames",
  "10-U11": "threshold accounting requires ReportUsage under a Host-minted Worker ExecutionLease",
  "10-U12": "lease cap behavior requires a Host-minted Worker ExecutionLease",
  "10-U13": "public frames cannot mint the autonomy approval envelope used by this assertion",
  "10-U15": "one endpoint session cannot vary principal visibility or mint a Worker settlement lease",
  "10-U16": "oversize-page rejection frames pass, but one configured endpoint cannot also exercise the capability-absence branch",
  "10-U17": "public frames cannot crash/restart the Host or inspect/recover reservation holds",
};

export const coordinationCoverage: readonly CoordinationCoverageRow[] = [
  scopedRow("04-D9", "public frames cannot admit the hosted-agent target needed to drive a budget-blocked Dispatch and deny its Ask"),
  {
    checklistId: "04-D10",
    caseRef: "conformance/ts/coordination-surface-conformance.ts:caseSpec04D10",
    fake: "pass",
    real: "pass",
    note: "the same generated Request/Response case runs against FakeHost and DurableHostRouter",
  },
  {
    checklistId: "04-D11",
    caseRef: "conformance/ts/coordination-surface-conformance.ts:caseSpec04D11",
    fake: "pass",
    real: "pass",
    note: "the same generated Request/Response case runs against FakeHost and DurableHostRouter",
  },
  ...Array.from({ length: 18 }, (_, index) => {
    const id = `06-C${index + 1}`;
    return scopedRow(id, askFindingById[id] ?? "endpoint behavioral sequence is implemented");
  }),
  ...Array.from({ length: 20 }, (_, index) => scopedRow(
    `08-W${index + 1}`,
    index === 2 || index === 19
      ? "schema/cron inspection is a client contract assertion and causes no endpoint behavior"
      : "SpaceService exposes a read-only roster, so public frames cannot admit the hosted-agent participant needed to set up executable Work; scheduler/Worker/bridge effect controls are also private",
  )),
  ...Array.from({ length: 17 }, (_, index) => {
    const id = `10-U${index + 1}`;
    return scopedRow(id, budgetFindingById[id] ?? "endpoint behavioral sequence is implemented");
  }),
];

import { describe, expect, test } from "bun:test";
import { ObservationEvidenceKind, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  encodeObservationSubmission,
  ObservationSubmissionProtocolError,
} from "./observation-submission-protocol.ts";
import vectors from "./fixtures/observation-submission-vectors.json";

const sourceUid = "obr_018f4a2b7c3e7d90a1b2c3d4e5f60711";
const receipt = {
  sourceUid,
  providerRef: "claude",
  idempotencyKey: "key-1",
  providerSessionRef: "session-1",
  evidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED,
  reportedLaunchClassification: ReportedLaunchClassification.INTERACTIVE_SURFACE,
};

describe("observation submission envelope", () => {
  test("emits the Swift v2 known-byte layout with classification", () => {
    const actual = encodeObservationSubmission(new Uint8Array(32).fill(9), receipt);
    const expected = Uint8Array.from(("020020" + "09".repeat(32) +
      "00246f62725f3031386634613262376333653764393061316232633364346535663630373131" +
      "0006636c61756465" + "00056b65792d31" + "000973657373696f6e2d31" + "0302").match(/../gu)!, byte => Number.parseInt(byte, 16));
    expect(actual).toEqual(expected);
    expect(actual.byteLength).toBeLessThanOrEqual(1500);
  });

  test.each([
    ["token length", () => encodeObservationSubmission(new Uint8Array(31), receipt)],
    ["source UID", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, sourceUid: "obr_" + "a".repeat(32) })],
    ["provider control", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, providerRef: "claude\u0001" })],
    ["invalid key", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, idempotencyKey: "key\u0001" })],
    ["session control", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, providerSessionRef: "session\u0085" })],
    ["lone surrogate", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, providerSessionRef: "session\ud800" })],
    ["unknown evidence", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, evidenceKind: 7 as ObservationEvidenceKind })],
    ["unspecified classification", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, reportedLaunchClassification: ReportedLaunchClassification.UNSPECIFIED })],
    ["conflicting classification", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, reportedLaunchClassification: ReportedLaunchClassification.CONFLICTING })],
    ["unknown classification byte", () => encodeObservationSubmission(new Uint8Array(32), { ...receipt, reportedLaunchClassification: 5 as ReportedLaunchClassification })],
  ])("rejects %s", (_name, encode) => {
    expect(encode).toThrow(ObservationSubmissionProtocolError);
  });

  test("retains valid multibyte provider and session text", () => {
    expect(encodeObservationSubmission(new Uint8Array(32), {
      ...receipt, providerRef: "claude-é", providerSessionRef: "session-😀",
    }).byteLength).toBeGreaterThan(0);
  });

  test("shares pinned v1/v2 boundary vectors with Swift", () => {
    expect(vectors.map(vector => [vector.name, vector.submissionBytes])).toEqual([
      ["v1Minimal", 83], ["v1Maximal", 1488], ["v2Minimal", 84], ["v2Maximal", 1489],
      ["v2Classification0", 84], ["v2Classification4", 84], ["v2Classification5", 84],
      ["v2TrailingByte", 85], ["v1TrailingByte", 84],
    ]);
    const byName = new Map(vectors.map(vector => [vector.name, vector]));
    for (const [name, providerRef, idempotencyKey, providerSessionRef, classification] of [
      ["v2Minimal", "a", "a", "a", ReportedLaunchClassification.INTERACTIVE_SURFACE],
      ["v2Maximal", "p".repeat(256), "k".repeat(128), "s".repeat(1024), ReportedLaunchClassification.AUTOMATION],
    ] as const) {
      const body = encodeObservationSubmission(new Uint8Array(32).fill(9), {
        sourceUid, providerRef, idempotencyKey, providerSessionRef,
        evidenceKind: ObservationEvidenceKind.INPUT_SUBMITTED,
        reportedLaunchClassification: classification,
      });
      expect(Buffer.from(body).toString("hex")).toBe(byName.get(name)!.submissionHex);
    }
  });
});

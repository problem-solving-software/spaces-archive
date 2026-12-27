import { describe, expect, test } from "bun:test";
import {
  DIAGNOSTIC_SCHEMA_NAMES,
  encodeCompatibilityArtifact,
  encodeCompatibilityObservationRecord,
  decodeCompatibilityArtifact,
  encodeCompatibilityReceipt,
  decodeCompatibilityReceipt,
  encodeCompatibilityTerminal,
  decodeCompatibilityTerminal,
  type DiagnosticObservation,
} from "./codex-compatibility-artifact.ts";

const encoder = new TextEncoder();
const seal = Uint8Array.from({ length: 60 }, (_, index) => index);
const bodies = [
  encoder.encode('{"a":2,"z":1}'),
  encoder.encode('{"v2":true}'),
  encoder.encode('{"oneOf":[]}'),
  encoder.encode('{"properties":{}}'),
  encoder.encode('{"notifications":[]}'),
  encoder.encode('{"result":{}}'),
] as const;

function observation(): DiagnosticObservation {
  return { version: "codex-cli 0.149.0", candidateSeal: seal, bodies };
}

describe("SPCD compatibility artifact codec", () => {
  test("round-trips two equal observations with fixed framing and six bodies", () => {
    const bytes = encodeCompatibilityArtifact([observation(), observation()]);
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x53, 0x50, 0x43, 0x44, 0, 1, 0, 2]);
    const decoded = decodeCompatibilityArtifact(bytes);
    expect(decoded.observations).toHaveLength(2);
    expect(decoded.observations[0]?.version).toBe("codex-cli 0.149.0");
    expect(decoded.observations[0]?.bodies.map((body) => new TextDecoder().decode(body)))
      .toEqual(bodies.map((body) => new TextDecoder().decode(body)));
    expect(decoded.observations[0]?.manifest.bodies.map((body) => body.name))
      .toEqual([...DIAGNOSTIC_SCHEMA_NAMES]);
  });

  test("accepts body-different observations but rejects version drift and non-canonical bytes", () => {
    expect(() => encodeCompatibilityArtifact([
      observation(), { ...observation(), version: "codex-cli 0.150.0" },
    ])).toThrow();
    const different = { ...observation(), bodies: [encoder.encode('{"a":3,"z":1}'), ...bodies.slice(1)] as unknown as DiagnosticObservation["bodies"] };
    expect(decodeCompatibilityArtifact(encodeCompatibilityArtifact([observation(), different]))
      .observations[1].manifest.bodies[0]?.canonical_sha256)
      .not.toBe(decodeCompatibilityArtifact(encodeCompatibilityArtifact([observation(), different]))
        .observations[0].manifest.bodies[0]?.canonical_sha256);
    expect(() => encodeCompatibilityArtifact([
      { ...observation(), bodies: [encoder.encode('{"b":1,"a":2}'), ...bodies.slice(1)] as unknown as DiagnosticObservation["bodies"] }, observation(),
    ])).toThrow();
  });

  test("decodes independently framed observations when a body length differs", () => {
    const longerBodies = [encoder.encode('{"a":2,"extra":0,"z":1}'), ...bodies.slice(1)] as unknown as DiagnosticObservation["bodies"];
    const first = encodeCompatibilityObservationRecord(observation());
    const second = encodeCompatibilityObservationRecord({ ...observation(), bodies: longerBodies });
    const bytes = new Uint8Array(8 + 4 + first.byteLength + 4 + second.byteLength);
    bytes.set([0x53, 0x50, 0x43, 0x44, 0, 1, 0, 2]);
    const write = (offset: number, value: number) => {
      bytes[offset] = value >>> 24; bytes[offset + 1] = value >>> 16;
      bytes[offset + 2] = value >>> 8; bytes[offset + 3] = value;
    };
    write(8, first.byteLength); bytes.set(first, 12);
    const secondOffset = 12 + first.byteLength;
    write(secondOffset, second.byteLength); bytes.set(second, secondOffset + 4);
    expect(decodeCompatibilityArtifact(bytes).observations[1].bodies[0]?.byteLength)
      .toBe(longerBodies[0].byteLength);
  });

  test("enforces printable version, seal, body, aggregate, and container bounds", () => {
    expect(() => encodeCompatibilityArtifact([
      { ...observation(), version: "\n" }, observation(),
    ])).toThrow();
    expect(() => encodeCompatibilityArtifact([
      { ...observation(), candidateSeal: new Uint8Array(59) }, observation(),
    ])).toThrow();
    expect(() => encodeCompatibilityArtifact([
      { ...observation(), bodies: [new Uint8Array(0), ...bodies.slice(1)] as unknown as DiagnosticObservation["bodies"] }, observation(),
    ])).toThrow();
  });

  test("round-trips exact receipt bytes and one-LF terminal bytes", () => {
    const receipt = {
      artifact_name: "observations.spcd",
      artifact_sha256: "a".repeat(64),
      artifact_size_bytes: 123,
      bodies: DIAGNOSTIC_SCHEMA_NAMES.map((name) => ({
        name, canonical_sha256s: ["b".repeat(64), "f".repeat(64)] as const,
      })),
      candidate_seal_sha256: "c".repeat(64),
      format_ref: "spaces.codex-compatibility-diagnostic-receipt.v1",
      observation_count: 2,
      transaction_nonce_hex: "d".repeat(64),
      version: "codex-cli 0.149.0",
    } as const;
    const receiptBytes = encodeCompatibilityReceipt(receipt);
    expect(receiptBytes.at(-1)).not.toBe(0x0a);
    expect(decodeCompatibilityReceipt(receiptBytes)).toEqual(receipt);
    const terminal = {
      artifact_sha256: receipt.artifact_sha256,
      artifact_size_bytes: receipt.artifact_size_bytes,
      check: "codex-compatibility-diagnostic",
      evidence_set_name: `codex-compatibility-diagnostic-v1-${receipt.transaction_nonce_hex}`,
      classification_sha256: "f".repeat(64),
      classification_size_bytes: 456,
      format_ref: "spaces.codex-compatibility-diagnostic-terminal.v1",
      receipt_sha256: "e".repeat(64),
      status: "pass",
      transaction_nonce_hex: receipt.transaction_nonce_hex,
    } as const;
    const terminalBytes = encodeCompatibilityTerminal(terminal);
    expect(terminalBytes.at(-1)).toBe(0x0a);
    expect(decodeCompatibilityTerminal(terminalBytes)).toEqual(terminal);
  });
});

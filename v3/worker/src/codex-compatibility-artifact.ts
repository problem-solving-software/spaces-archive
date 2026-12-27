import { createHash } from "node:crypto";
import {
  canonicalJson,
  parseStrictJsonBytes,
  validateJsonComplexity,
} from "./codex-schema-canonicalization.ts";

export const DIAGNOSTIC_SCHEMA_NAMES = Object.freeze([
  "codex_app_server_protocol.schemas.json",
  "codex_app_server_protocol.v2.schemas.json",
  "ClientRequest.json",
  "ClientNotification.json",
  "ServerNotification.json",
  "v1/InitializeResponse.json",
] as const);

export const DIAGNOSTIC_MANIFEST_MAX_BYTES = 16_384;
export const DIAGNOSTIC_BODY_MAX_BYTES = 16_777_216;
export const DIAGNOSTIC_BODY_AGGREGATE_MAX_BYTES = 100_663_296;
export const DIAGNOSTIC_CONTAINER_MAX_BYTES = 201_359_432;
const SEAL_BYTES = 60;
const encoder = new TextEncoder();

export class CompatibilityArtifactError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "CompatibilityArtifactError";
  }
}

export type DiagnosticBodies = readonly [
  Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array,
];

export interface DiagnosticObservation {
  readonly version: string;
  readonly candidateSeal: Uint8Array;
  readonly bodies: DiagnosticBodies;
}

export interface DiagnosticManifestBody {
  readonly name: (typeof DIAGNOSTIC_SCHEMA_NAMES)[number];
  readonly size_bytes: number;
  readonly canonical_sha256: string;
}

export interface DiagnosticManifest {
  readonly format_ref: "spaces.codex-compatibility-observation.v1";
  readonly version: string;
  readonly candidate_seal_hex: string;
  readonly candidate_seal_sha256: string;
  readonly body_count: 6;
  readonly bodies: readonly DiagnosticManifestBody[];
}

export interface DiagnosticArtifactObservation extends DiagnosticObservation {
  readonly manifest: DiagnosticManifest;
}

export interface DiagnosticArtifact {
  readonly observations: readonly [DiagnosticArtifactObservation, DiagnosticArtifactObservation];
}

export interface DiagnosticReceiptInput {
  readonly artifact_name: "observations.spcd";
  readonly artifact_sha256: string;
  readonly artifact_size_bytes: number;
  readonly bodies: readonly {
    readonly name: string;
    readonly canonical_sha256s: readonly [string, string];
  }[];
  readonly candidate_seal_sha256: string;
  readonly format_ref: "spaces.codex-compatibility-diagnostic-receipt.v1";
  readonly observation_count: 2;
  readonly transaction_nonce_hex: string;
  readonly version: string;
}

export type DiagnosticReceipt = DiagnosticReceiptInput;

export interface DiagnosticTerminalInput {
  readonly artifact_sha256: string;
  readonly artifact_size_bytes: number;
  readonly check: "codex-compatibility-diagnostic";
  readonly classification_sha256: string;
  readonly classification_size_bytes: number;
  readonly evidence_set_name: string;
  readonly format_ref: "spaces.codex-compatibility-diagnostic-terminal.v1";
  readonly receipt_sha256: string;
  readonly status: "pass";
  readonly transaction_nonce_hex: string;
}

export type DiagnosticTerminal = DiagnosticTerminalInput;

export function encodeCompatibilityArtifact(
  observations: readonly [DiagnosticObservation, DiagnosticObservation],
): Uint8Array {
  if (observations.length !== 2) fail("OBSERVATION_COUNT_INVALID");
  const records = observations.map((observation) => encodeRecord(observation));
  const recordLengths = records.map((record) => record.byteLength);
  let total = 8;
  for (const record of records) total = checkedAdd(total, 4 + record.byteLength);
  if (total > DIAGNOSTIC_CONTAINER_MAX_BYTES) fail("CONTAINER_LIMIT_EXCEEDED");
  if (!sameCandidate(observations[0], observations[1])) fail("OBSERVATIONS_MISMATCH");
  const output = new Uint8Array(total);
  output.set([0x53, 0x50, 0x43, 0x44], 0);
  writeU16(output, 4, 1);
  writeU16(output, 6, 2);
  let offset = 8;
  records.forEach((record, index) => {
    writeU32(output, offset, recordLengths[index]!);
    offset += 4;
    output.set(record, offset);
    offset += record.byteLength;
  });
  return output;
}

/** Encodes one independently settled observation record for the private broker route. */
export function encodeCompatibilityObservationRecord(
  observation: DiagnosticObservation,
): Uint8Array {
  return encodeRecord(observation);
}

export function decodeCompatibilityArtifact(bytes: Uint8Array): DiagnosticArtifact {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > DIAGNOSTIC_CONTAINER_MAX_BYTES) {
    fail("CONTAINER_LIMIT_EXCEEDED");
  }
  if (bytes.byteLength < 8 || bytes[0] !== 0x53 || bytes[1] !== 0x50 || bytes[2] !== 0x43 || bytes[3] !== 0x44) {
    fail("ARTIFACT_INVALID");
  }
  if (readU16(bytes, 4) !== 1 || readU16(bytes, 6) !== 2) fail("ARTIFACT_HEADER_INVALID");
  let offset = 8;
  const observations: DiagnosticArtifactObservation[] = [];
  for (let index = 0; index < 2; index += 1) {
    const length = readU32(bytes, offset);
    offset += 4;
    if (length > bytes.byteLength - offset) fail("ARTIFACT_TRUNCATED");
    observations.push(decodeRecord(bytes.slice(offset, offset + length)));
    offset += length;
  }
  if (offset !== bytes.byteLength || observations.length !== 2) fail("ARTIFACT_TRAILING_BYTES");
  if (!sameCandidate(observations[0]!, observations[1]!)) fail("OBSERVATIONS_MISMATCH");
  return { observations: [observations[0]!, observations[1]!] };
}

export function encodeCompatibilityReceipt(input: DiagnosticReceiptInput): Uint8Array {
  validateReceipt(input);
  return encoder.encode(canonicalJson(input));
}

export function decodeCompatibilityReceipt(bytes: Uint8Array): DiagnosticReceipt {
  if (bytes.at(-1) === 0x0a) fail("RECEIPT_NEWLINE");
  const value = decodeCanonicalObject(bytes);
  validateReceipt(value);
  return value;
}

export function encodeCompatibilityTerminal(input: DiagnosticTerminalInput): Uint8Array {
  validateTerminal(input);
  const json = encoder.encode(canonicalJson(input));
  const output = new Uint8Array(checkedAdd(json.byteLength, 1));
  output.set(json);
  output[json.byteLength] = 0x0a;
  return output;
}

export function decodeCompatibilityTerminal(bytes: Uint8Array): DiagnosticTerminal {
  if (bytes.byteLength < 1 || bytes.at(-1) !== 0x0a) fail("TERMINAL_NEWLINE");
  const value = decodeCanonicalObject(bytes.slice(0, -1));
  validateTerminal(value);
  return value;
}

function encodeRecord(observation: DiagnosticObservation): Uint8Array {
  const manifest = makeManifest(observation);
  const manifestBytes = encoder.encode(canonicalJson(manifest));
  if (manifestBytes.byteLength > DIAGNOSTIC_MANIFEST_MAX_BYTES) fail("MANIFEST_LIMIT_EXCEEDED");
  const bodies = observation.bodies.map(canonicalBody);
  let bodyAggregate = 0;
  for (const body of bodies) bodyAggregate = checkedAdd(bodyAggregate, body.byteLength);
  if (bodyAggregate > DIAGNOSTIC_BODY_AGGREGATE_MAX_BYTES) fail("BODY_AGGREGATE_LIMIT_EXCEEDED");
  let total = checkedAdd(4, manifestBytes.byteLength);
  for (const body of bodies) total = checkedAdd(total, checkedAdd(4, body.byteLength));
  if (total > 0xffffffff) fail("LENGTH_OVERFLOW");
  const output = new Uint8Array(total);
  writeU32(output, 0, manifestBytes.byteLength);
  output.set(manifestBytes, 4);
  let offset = 4 + manifestBytes.byteLength;
  for (const body of bodies) {
    writeU32(output, offset, body.byteLength);
    offset += 4;
    output.set(body, offset);
    offset += body.byteLength;
  }
  return output;
}

function decodeRecord(bytes: Uint8Array): DiagnosticArtifactObservation {
  let offset = 0;
  const manifestLength = readU32(bytes, offset);
  offset += 4;
  if (manifestLength > DIAGNOSTIC_MANIFEST_MAX_BYTES || manifestLength > bytes.byteLength - offset) {
    fail("MANIFEST_INVALID");
  }
  const manifestBytes = bytes.slice(offset, offset + manifestLength);
  offset += manifestLength;
  const manifest = decodeManifest(manifestBytes);
  const bodies: Uint8Array[] = [];
  for (let index = 0; index < 6; index += 1) {
    const length = readU32(bytes, offset);
    offset += 4;
    if (length === 0 || length > DIAGNOSTIC_BODY_MAX_BYTES || length > bytes.byteLength - offset) {
      fail("BODY_INVALID");
    }
    const body = canonicalBody(bytes.slice(offset, offset + length));
    if (body.byteLength !== manifest.bodies[index]!.size_bytes || sha256(body) !== manifest.bodies[index]!.canonical_sha256) {
      fail("BODY_DIGEST_MISMATCH");
    }
    bodies.push(body);
    offset += length;
  }
  if (offset !== bytes.byteLength) fail("RECORD_TRAILING_BYTES");
  const candidateSeal = fromHex(manifest.candidate_seal_hex, 120);
  return {
    version: manifest.version,
    candidateSeal,
    bodies: bodies as unknown as DiagnosticBodies,
    manifest,
  };
}

function makeManifest(observation: DiagnosticObservation): DiagnosticManifest {
  validateObservation(observation);
  const bodyEntries = observation.bodies.map((body, index) => {
    const canonical = canonicalBody(body);
    return {
      name: DIAGNOSTIC_SCHEMA_NAMES[index]!,
      size_bytes: canonical.byteLength,
      canonical_sha256: sha256(canonical),
    };
  });
  return {
    format_ref: "spaces.codex-compatibility-observation.v1",
    version: observation.version,
    candidate_seal_hex: toHex(observation.candidateSeal),
    candidate_seal_sha256: sha256(observation.candidateSeal),
    body_count: 6,
    bodies: bodyEntries,
  };
}

function decodeManifest(bytes: Uint8Array): DiagnosticManifest {
  const value = decodeCanonicalObject(bytes);
  if (!hasExactKeys(value, ["format_ref", "version", "candidate_seal_hex", "candidate_seal_sha256", "body_count", "bodies"])) {
    fail("MANIFEST_KEYS_INVALID");
  }
  if (value.format_ref !== "spaces.codex-compatibility-observation.v1" || value.body_count !== 6 ||
      !Array.isArray(value.bodies) || value.bodies.length !== 6) fail("MANIFEST_INVALID");
  const version = value.version;
  if (typeof version !== "string") fail("VERSION_INVALID");
  validateVersion(version);
  const candidateSeal = value.candidate_seal_hex;
  const sealDigest = value.candidate_seal_sha256;
  if (typeof candidateSeal !== "string" || typeof sealDigest !== "string" ||
      !/^[0-9a-f]{120}$/.test(candidateSeal) || !/^[0-9a-f]{64}$/.test(sealDigest) ||
      sha256(fromHex(candidateSeal, 120)) !== sealDigest) fail("SEAL_INVALID");
  const bodies = value.bodies.map((entry, index) => {
    if (!isRecord(entry) || !hasExactKeys(entry, ["name", "size_bytes", "canonical_sha256"])) fail("MANIFEST_BODY_INVALID");
    const name = entry.name;
    const size = entry.size_bytes;
    const digest = entry.canonical_sha256;
    if (name !== DIAGNOSTIC_SCHEMA_NAMES[index] || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > DIAGNOSTIC_BODY_MAX_BYTES ||
        typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) fail("MANIFEST_BODY_INVALID");
    return { name, size_bytes: size, canonical_sha256: digest } as DiagnosticManifestBody;
  });
  return {
    format_ref: "spaces.codex-compatibility-observation.v1", version,
    candidate_seal_hex: candidateSeal, candidate_seal_sha256: sealDigest,
    body_count: 6, bodies,
  };
}

function canonicalBody(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > DIAGNOSTIC_BODY_MAX_BYTES) fail("BODY_LIMIT_EXCEEDED");
  let value: unknown;
  try {
    value = parseStrictJsonBytes(bytes);
    validateJsonComplexity(value);
  } catch (error) {
    fail("BODY_JSON_INVALID", error);
  }
  const canonical = encoder.encode(canonicalJson(value));
  if (canonical.byteLength !== bytes.byteLength || canonical.some((byte, index) => byte !== bytes[index])) {
    fail("BODY_NOT_CANONICAL");
  }
  return Uint8Array.from(canonical);
}

function validateObservation(observation: DiagnosticObservation): void {
  if (observation === null || typeof observation !== "object" || !Array.isArray(observation.bodies) || observation.bodies.length !== 6) fail("OBSERVATION_INVALID");
  validateVersion(observation.version);
  if (!(observation.candidateSeal instanceof Uint8Array) || observation.candidateSeal.byteLength !== SEAL_BYTES) fail("SEAL_INVALID");
  for (const body of observation.bodies) canonicalBody(body);
}

function validateVersion(version: unknown): asserts version is string {
  if (typeof version !== "string" || version.length < 1 || version.length > 256 || [...version].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) > 0x7e)) fail("VERSION_INVALID");
}

function validateReceipt(value: unknown): asserts value is DiagnosticReceiptInput {
  if (!isRecord(value) || !hasExactKeys(value, ["artifact_name", "artifact_sha256", "artifact_size_bytes", "bodies", "candidate_seal_sha256", "format_ref", "observation_count", "transaction_nonce_hex", "version"])) fail("RECEIPT_KEYS_INVALID");
  if (value.artifact_name !== "observations.spcd" || value.format_ref !== "spaces.codex-compatibility-diagnostic-receipt.v1" || value.observation_count !== 2 ||
      !hash(value.artifact_sha256) || !hash(value.candidate_seal_sha256) || !nonce(value.transaction_nonce_hex)) fail("RECEIPT_INVALID");
  if (typeof value.artifact_size_bytes !== "number" || !Number.isSafeInteger(value.artifact_size_bytes) || value.artifact_size_bytes < 1 || value.artifact_size_bytes > DIAGNOSTIC_CONTAINER_MAX_BYTES) fail("RECEIPT_INVALID");
  validateVersion(value.version);
  if (!Array.isArray(value.bodies) || value.bodies.length !== 6) fail("RECEIPT_INVALID");
  value.bodies.forEach((body, index) => {
    if (!isRecord(body) || !hasExactKeys(body, ["name", "canonical_sha256s"]) ||
        body.name !== DIAGNOSTIC_SCHEMA_NAMES[index] ||
        !Array.isArray(body.canonical_sha256s) || body.canonical_sha256s.length !== 2 ||
        !body.canonical_sha256s.every(hash)) fail("RECEIPT_INVALID");
  });
}

function validateTerminal(value: unknown): asserts value is DiagnosticTerminalInput {
  if (!isRecord(value) || !hasExactKeys(value, ["artifact_sha256", "artifact_size_bytes", "check", "classification_sha256", "classification_size_bytes", "evidence_set_name", "format_ref", "receipt_sha256", "status", "transaction_nonce_hex"])) fail("TERMINAL_KEYS_INVALID");
  if (!hash(value.artifact_sha256) || !hash(value.classification_sha256) ||
      !hash(value.receipt_sha256) || !nonce(value.transaction_nonce_hex) ||
      value.check !== "codex-compatibility-diagnostic" || value.status !== "pass" || value.format_ref !== "spaces.codex-compatibility-diagnostic-terminal.v1" ||
      value.evidence_set_name !== `codex-compatibility-diagnostic-v1-${value.transaction_nonce_hex}` ||
      typeof value.artifact_size_bytes !== "number" || !Number.isSafeInteger(value.artifact_size_bytes) || value.artifact_size_bytes < 1 || value.artifact_size_bytes > DIAGNOSTIC_CONTAINER_MAX_BYTES ||
      typeof value.classification_size_bytes !== "number" || !Number.isSafeInteger(value.classification_size_bytes) || value.classification_size_bytes < 1 || value.classification_size_bytes > 1024 * 1024) fail("TERMINAL_INVALID");
}

function decodeCanonicalObject(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try { value = parseStrictJsonBytes(bytes); validateJsonComplexity(value); } catch (error) { fail("JSON_INVALID", error); }
  if (!isRecord(value) || encoder.encode(canonicalJson(value)).some((byte, index) => byte !== bytes[index]) || encoder.encode(canonicalJson(value)).byteLength !== bytes.byteLength) fail("NON_CANONICAL_JSON");
  return value;
}

function sameCandidate(left: DiagnosticObservation, right: DiagnosticObservation): boolean {
  validateObservation(left); validateObservation(right);
  return left.version === right.version &&
    toHex(left.candidateSeal) === toHex(right.candidateSeal);
}

function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value); }
function nonce(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value); }
function toHex(bytes: Uint8Array): string { return Buffer.from(bytes).toString("hex"); }
function fromHex(value: string, length: number): Uint8Array {
  if (!new RegExp(`^[0-9a-f]{${length}}$`).test(value)) fail("HEX_INVALID");
  return Uint8Array.from(Buffer.from(value, "hex"));
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}
function checkedAdd(left: number, right: number): number {
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || left < 0 || right < 0 || left > Number.MAX_SAFE_INTEGER - right) fail("LENGTH_OVERFLOW");
  return left + right;
}
function readU16(bytes: Uint8Array, offset: number): number { if (offset + 2 > bytes.byteLength) fail("ARTIFACT_TRUNCATED"); return (bytes[offset]! << 8) | bytes[offset + 1]!; }
function readU32(bytes: Uint8Array, offset: number): number { if (offset + 4 > bytes.byteLength) fail("ARTIFACT_TRUNCATED"); return bytes[offset]! * 0x1000000 + (bytes[offset + 1]! << 16) + (bytes[offset + 2]! << 8) + bytes[offset + 3]!; }
function writeU16(bytes: Uint8Array, offset: number, value: number): void { bytes[offset] = value >>> 8; bytes[offset + 1] = value & 0xff; }
function writeU32(bytes: Uint8Array, offset: number, value: number): void { bytes[offset] = value >>> 24; bytes[offset + 1] = value >>> 16; bytes[offset + 2] = value >>> 8; bytes[offset + 3] = value; }
function fail(code: string, cause?: unknown): never { throw new CompatibilityArtifactError(code, cause instanceof Error ? { cause } : undefined); }

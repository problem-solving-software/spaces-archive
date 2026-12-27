import { describe, expect, test } from "bun:test";
import { clone, fromBinary } from "@bufbuild/protobuf";
import type {
  KeyProof,
  SessionAuthTranscript,
} from "../src/index.ts";
import {
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
  sessionAuthSigningMaterial,
  verifySessionAuthTranscript,
} from "../src/index.ts";

type SessionAuthVector = Readonly<{
  name: string;
  algorithm: "ed25519" | "p256-sha256";
  transcript_type: string;
  canonical_transcript_hex: string;
  transcript_sha256_hex: string;
  signing_payload_hex: string;
  principal_public_key_hex: string;
  principal_signature_hex: string;
  client_public_key_hex: string;
  client_signature_hex: string;
}>;

type SessionAuthFixture = Readonly<{
  encoding: string;
  domain: string;
  key_notice: string;
  vectors: readonly SessionAuthVector[];
}>;

const fixture = (await Bun.file(
  new URL("../../../conformance/fixtures/v1/session-auth.json", import.meta.url),
).json()) as SessionAuthFixture;

describe("cross-language SessionAuthTranscript vectors", () => {
  test("declares test-only Ed25519 and P-256 vectors with no private material", () => {
    expect(fixture.encoding).toBe("spaces.canonical-proto.v1");
    expect(fixture.domain).toBe("spaces.v1/session-auth-transcript/1");
    expect(fixture.key_notice).toContain("test-only");
    expect(fixture.key_notice).toContain("Private key material is intentionally omitted");
    expect(fixture.vectors.map(({ algorithm }) => algorithm)).toEqual([
      "ed25519",
      "p256-sha256",
    ]);
    expect(Object.keys(fixture.vectors[0] ?? {})).not.toContain("private_key_hex");
  });

  for (const vector of fixture.vectors) {
    test(`${vector.name} reproduces canonical bytes, digest, payload, and both proofs`, () => {
      const transcript = signedTranscript(vector);
      const proof = keyProof(transcript);
      const material = sessionAuthSigningMaterial(transcript);

      expect(vector.transcript_type).toBe("spaces.v1.SessionAuthTranscript");
      expect(material.canonicalTranscript.toHex()).toBe(
        vector.canonical_transcript_hex,
      );
      expect(material.transcriptDigest.toHex()).toBe(vector.transcript_sha256_hex);
      expect(material.signingPayload.toHex()).toBe(vector.signing_payload_hex);
      expect(proof.principalKey?.publicKey.toHex()).toBe(
        vector.principal_public_key_hex,
      );
      expect(proof.clientKey?.publicKey.toHex()).toBe(vector.client_public_key_hex);
      expect(proof.signature).toHaveLength(64);
      expect(proof.clientSignature).toHaveLength(64);
      if (vector.algorithm === "ed25519") {
        expect(proof.principalKey?.algorithm).toBe(SigningAlgorithm.ED25519);
        expect(proof.principalKey?.publicKey).toHaveLength(32);
      } else {
        expect(proof.principalKey?.algorithm).toBe(SigningAlgorithm.P256_SHA256);
        expect(proof.principalKey?.publicKey).toHaveLength(65);
        expect(proof.principalKey?.publicKey[0]).toBe(0x04);
      }
      expect(verifySessionAuthTranscript(transcript, true)).toBe(true);

      const changedPrincipalSignature = clone(SessionAuthTranscriptSchema, transcript);
      keyProof(changedPrincipalSignature).signature.fill(0x5a);
      expect(
        sessionAuthSigningMaterial(changedPrincipalSignature).canonicalTranscript.toHex(),
      ).toBe(vector.canonical_transcript_hex);
      expect(verifySessionAuthTranscript(changedPrincipalSignature, true)).toBe(false);

      const changedClientSignature = clone(SessionAuthTranscriptSchema, transcript);
      keyProof(changedClientSignature).clientSignature?.fill(0xa5);
      expect(
        sessionAuthSigningMaterial(changedClientSignature).canonicalTranscript.toHex(),
      ).toBe(vector.canonical_transcript_hex);
      expect(verifySessionAuthTranscript(changedClientSignature, true)).toBe(false);
    });
  }

  test("Ed25519 proofs reject every relevant ServerHello and ClientHello mutation", () => {
    const vector = fixture.vectors[0]!;
    const cases: readonly [string, (value: SessionAuthTranscript) => void][] = [
      ["challenge", (value) => { value.serverHello!.authChallenge[0]! ^= 0xff; }],
      ["host uid", (value) => { value.serverHello!.hostUid += "f"; }],
      ["server revision", (value) => { value.serverHello!.maxRevision += 1; }],
      ["offered capability", (value) => { value.serverHello!.capabilities[0]!.name += ".changed"; }],
      ["capability limit", (value) => {
        value.serverHello!.capabilities[0]!.limits["max_page_size"] = 100n;
      }],
      ["limits", (value) => { value.serverHello!.limits!.maxFrameBytes += 1; }],
      ["signing algorithm offer", (value) => {
        value.serverHello!.authSigningAlgorithms = [SigningAlgorithm.P256_SHA256];
      }],
      ["Host key", (value) => { value.serverHello!.hostSigningKey!.publicKey[0]! ^= 0xff; }],
      ["client revision", (value) => { value.clientHello!.revision += 1; }],
      ["requested capability", (value) => { value.clientHello!.requestedCapabilities[0]!.version += 1; }],
      ["ClientInfo", (value) => { value.clientHello!.client!.clientType = "spaces-ios"; }],
      ["client uid", (value) => {
        const proof = keyProof(value);
        proof.clientUid = `${proof.clientUid ?? ""}f`;
      }],
      ["client key", (value) => { keyProof(value).clientKey!.publicKey[0]! ^= 0xff; }],
      ["principal key", (value) => { keyProof(value).principalKey!.publicKey[0]! ^= 0xff; }],
    ];

    for (const [name, mutate] of cases) {
      const changed = signedTranscript(vector);
      mutate(changed);
      expect(verifySessionAuthTranscript(changed, true), name).toBe(false);
    }
  });

  test("P-256 accepts only 65-byte SEC1 keys and 64-byte raw signatures", () => {
    const vector = fixture.vectors[1]!;
    const malformedKey = signedTranscript(vector);
    keyProof(malformedKey).principalKey!.publicKey = new Uint8Array(64);
    expect(verifySessionAuthTranscript(malformedKey, true)).toBe(false);

    const derSignature = signedTranscript(vector);
    keyProof(derSignature).signature = rawP256SignatureToDER(
      keyProof(derSignature).signature,
    );
    expect(verifySessionAuthTranscript(derSignature, true)).toBe(false);

    const malformedPoint = signedTranscript(vector);
    keyProof(malformedPoint).principalKey!.publicKey = Uint8Array.from([
      0x04,
      ...new Uint8Array(64),
    ]);
    expect(verifySessionAuthTranscript(malformedPoint, true)).toBe(false);

    const guessedFromLength = signedTranscript(vector);
    keyProof(guessedFromLength).principalKey!.algorithm = SigningAlgorithm.ED25519;
    expect(verifySessionAuthTranscript(guessedFromLength, true)).toBe(false);
  });

  test("authentication requires both hellos, a 32-byte challenge, and an offered algorithm", () => {
    const vector = fixture.vectors[0]!;
    const missingServer = signedTranscript(vector);
    missingServer.serverHello = undefined;
    expect(verifySessionAuthTranscript(missingServer, true)).toBe(false);

    const shortChallenge = signedTranscript(vector);
    shortChallenge.serverHello!.authChallenge = new Uint8Array(31);
    expect(verifySessionAuthTranscript(shortChallenge, true)).toBe(false);

    const unoffered = signedTranscript(vector);
    unoffered.serverHello!.authSigningAlgorithms = [SigningAlgorithm.P256_SHA256];
    expect(verifySessionAuthTranscript(unoffered, true)).toBe(false);
  });

  test("canonical authentication rejects retained unknown fields", () => {
    const vector = fixture.vectors[0]!;
    const bytes = concatBytes(
      Uint8Array.fromHex(vector.canonical_transcript_hex),
      Uint8Array.of(0xf8, 0x07, 0x01),
    );
    const transcript = fromBinary(SessionAuthTranscriptSchema, bytes);
    expect(() => sessionAuthSigningMaterial(transcript)).toThrow(
      "session-auth transcript contains unknown fields",
    );
  });
});

function signedTranscript(vector: SessionAuthVector): SessionAuthTranscript {
  const transcript = fromBinary(
    SessionAuthTranscriptSchema,
    Uint8Array.fromHex(vector.canonical_transcript_hex),
  );
  const proof = keyProof(transcript);
  proof.signature = Uint8Array.fromHex(vector.principal_signature_hex);
  proof.clientSignature = Uint8Array.fromHex(vector.client_signature_hex);
  return transcript;
}

function keyProof(transcript: SessionAuthTranscript): KeyProof {
  const credential = transcript.clientHello?.auth?.credential;
  if (credential?.case !== "keyProof") {
    throw new Error("fixture ClientHello omitted KeyProof");
  }
  return credential.value;
}

function concatBytes(...values: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((sum, value) => sum + value.length, 0));
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.length;
  }
  return result;
}

function rawP256SignatureToDER(raw: Uint8Array): Uint8Array {
  if (raw.length !== 64) throw new RangeError("P-256 raw signature must be 64 bytes");
  const integer = (input: Uint8Array): Uint8Array => {
    let offset = 0;
    while (offset < input.length - 1 && input[offset] === 0) offset += 1;
    const value = input.slice(offset);
    const prefix = (value[0]! & 0x80) === 0 ? [] : [0];
    return Uint8Array.from([0x02, value.length + prefix.length, ...prefix, ...value]);
  };
  const r = integer(raw.slice(0, 32));
  const s = integer(raw.slice(32));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
}

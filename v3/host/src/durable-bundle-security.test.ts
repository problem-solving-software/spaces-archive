import { afterEach, describe, expect, test } from "bun:test";
import { clone, create, fromBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BundleManifestSchema,
  BundleRecipientSchema,
  BundleSignatureSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { ImportSpaceRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import {
  bundleSignerCandidate,
  parseAndVerifySignedBundle,
} from "../../shared/ts/bundle-container.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  BASELINE_BUNDLE_HPKE_SUITE,
  DurableBundleSecurityStore,
  bundleConfirmationReferenceDigest,
  bundleRecipientFingerprint,
  bundlePlaintextImportRequestDigest,
  type BundleRecipientKeyProvider,
  type BundleSecurityAction,
  type BundleSecurityAuthorization,
  type LocalBundleRecipientKeyDescriptor,
} from "./durable-bundle-security.ts";

type Fixture = {
  manifest_canonical_hex: string;
  signed_prefix_through_body_hex: string;
  signature_hex: string;
};

const fixture = await Bun.file(new URL(
  "../../conformance/fixtures/v1/storage-bundle-records.json",
  import.meta.url,
)).json() as Fixture;
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

const now = new Date("2026-07-15T00:00:00Z");
const approved = { authorizationReference: "approved:test-only" } as const;
const binding = {
  sessionUid: "ses_bundle_local",
  principalUid: "pri_bundle_owner",
  origin: "loopback",
} as const;

function sha256(value: string): Uint8Array {
  return createHash("sha256").update(value).digest();
}

function setup(options: { maxCandidates?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-bundle-security-"));
  directories.push(directory);
  const path = join(directory, "security.sqlite3");
  const provider = new MemoryRecipientProvider();
  const authorizations: Array<{ action: BundleSecurityAction; subject: Uint8Array }> = [];
  let currentTime = now;
  const configuration = {
    path,
    recipientKeyProvider: provider,
    authorizeMutation: (action: BundleSecurityAction, subject: Uint8Array, authorization: BundleSecurityAuthorization) => {
      authorizations.push({ action, subject: new Uint8Array(subject) });
      return authorization.authorizationReference === approved.authorizationReference;
    },
    clock: () => currentTime,
    randomReferenceBytes: () => sha256(`reference-${authorizations.length}`),
    maxPendingSignerCandidates: options.maxCandidates ?? 64,
  };
  return {
    path,
    provider,
    authorizations,
    open: () => new DurableBundleSecurityStore(configuration),
    setClock: (value: Date) => { currentTime = value; },
  };
}

class MemoryRecipientProvider implements BundleRecipientKeyProvider {
  readonly destroyed: string[] = [];
  readonly privateMaterial: Uint8Array[] = [];
  readonly #descriptors = new Map<string, LocalBundleRecipientKeyDescriptor>();
  #next = 1;
  failNextDestroy = false;

  create(suiteRef: string): LocalBundleRecipientKeyDescriptor {
    const handle = `test-recipient-${this.#next++}`;
    const privateBytes = sha256(`private:${handle}`);
    const descriptor = {
      handle,
      suiteRef,
      publicKey: sha256(`public:${handle}`),
      protection: "test-only-memory" as const,
    };
    this.privateMaterial.push(privateBytes);
    this.#descriptors.set(handle, descriptor);
    return { ...descriptor, publicKey: new Uint8Array(descriptor.publicKey) };
  }

  descriptor(handle: string): LocalBundleRecipientKeyDescriptor | undefined {
    const value = this.#descriptors.get(handle);
    return value === undefined ? undefined : { ...value, publicKey: new Uint8Array(value.publicKey) };
  }

  destroy(handle: string): void {
    if (this.failNextDestroy) {
      this.failNextDestroy = false;
      throw new Error("injected recipient-key deletion failure");
    }
    this.destroyed.push(handle);
    this.#descriptors.delete(handle);
  }

  forget(handle: string): void { this.#descriptors.delete(handle); }
}

function recipient(label: string) {
  const publicKey = sha256(label);
  return create(BundleRecipientSchema, {
    hpkeSuiteRef: BASELINE_BUNDLE_HPKE_SUITE,
    recipientPublicKey: publicKey,
    recipientKeyFingerprintSha256: bundleRecipientFingerprint(BASELINE_BUNDLE_HPKE_SUITE, publicKey),
  });
}

function parsedFixture() {
  const manifest = fromBinary(BundleManifestSchema, Uint8Array.fromHex(fixture.manifest_canonical_hex));
  const signature = canonicalProtoBytes(BundleSignatureSchema, create(BundleSignatureSchema, {
    algorithm: manifest.exportingHostKey!.algorithm,
    signingKeyFingerprintSha256: publicSigningKeyFingerprint(manifest.exportingHostKey!),
    signature: Uint8Array.fromHex(fixture.signature_hex),
  }));
  return parseAndVerifySignedBundle(Buffer.concat([
    Uint8Array.fromHex(fixture.signed_prefix_through_body_hex),
    encodeVarint(signature.length), signature,
  ]));
}

describe("DurableBundleSecurityStore", () => {
  test("canonical import request binding clears only the bearer confirmation", () => {
    const first = create(ImportSpaceRequestSchema, {
      sizeBytes: 123n,
      contentSha256: sha256("payload"),
      idempotencyKey: "import-1",
      localPlaintextConfirmationRef: "bpc_first",
    });
    const second = clone(ImportSpaceRequestSchema, first);
    second.localPlaintextConfirmationRef = "bpc_second";
    expect(bundlePlaintextImportRequestDigest(first))
      .toEqual(bundlePlaintextImportRequestDigest(second));
    second.idempotencyKey = "import-2";
    expect(bundlePlaintextImportRequestDigest(first))
      .not.toEqual(bundlePlaintextImportRequestDigest(second));
  });

  test("binds plaintext confirmation to exact local session and consumes it once", () => {
    const { path, open } = setup();
    let store = open();
    const requestDigest = sha256("request");
    const reference = store.mintPlaintextConfirmation({
      operation: "plaintext-import",
      requestDigestSha256: requestDigest,
      displayedSubjectDigestSha256: sha256("displayed warning"),
      binding,
      expiresAt: new Date(now.getTime() + 60_000),
    }, approved);
    expect(reference.startsWith("bpc_")).toBe(true);
    expect(() => store.consumePlaintextConfirmation({
      reference,
      operation: "plaintext-import",
      requestDigestSha256: requestDigest,
      binding: { ...binding, sessionUid: "ses_attacker" },
    })).toThrow("invalid or unavailable");
    store.close();

    store = open();
    store.consumePlaintextConfirmationDigest({
      referenceDigestSha256: bundleConfirmationReferenceDigest(reference),
      operation: "plaintext-import",
      requestDigestSha256: requestDigest,
      binding,
    });
    expect(() => store.consumePlaintextConfirmation({
      reference,
      operation: "plaintext-import",
      requestDigestSha256: requestDigest,
      binding,
    })).toThrow("invalid or unavailable");
    expect(() => store.mintPlaintextConfirmation({
      operation: "plaintext-export",
      requestDigestSha256: requestDigest,
      displayedSubjectDigestSha256: sha256("relay warning"),
      binding: { ...binding, origin: "non-loopback" },
      expiresAt: new Date(now.getTime() + 60_000),
    }, approved)).toThrow("loopback");
    store.close();

    const databaseBytes = readFileSync(path);
    expect(databaseBytes.includes(Buffer.from(reference))).toBe(false);
    expect(databaseBytes.includes(Buffer.from(approved.authorizationReference))).toBe(false);
  });

  test("serializes concurrent confirmation consumers to one winner", () => {
    const { open } = setup();
    const first = open();
    const requestDigest = sha256("concurrent-request");
    const reference = first.mintPlaintextConfirmation({
      operation: "plaintext-export",
      requestDigestSha256: requestDigest,
      displayedSubjectDigestSha256: sha256("destination"),
      binding,
      expiresAt: new Date(now.getTime() + 60_000),
    }, approved);
    const second = open();
    const attempts = [first, second].map((store) => {
      try {
        store.consumePlaintextConfirmation({
          reference, operation: "plaintext-export", requestDigestSha256: requestDigest, binding,
        });
        return "success";
      } catch {
        return "failure";
      }
    });
    expect(attempts.sort()).toEqual(["failure", "success"]);
    first.close();
    second.close();
  });

  test("requires ceremony-trusted exact recipients and revokes immediately", () => {
    const { open, authorizations } = setup();
    const store = open();
    const target = recipient("recipient-A");
    expect(() => store.requireTrustedExportRecipient(target)).toThrow("not trusted");
    const ceremony = sha256("ceremony-A");
    store.trustExportRecipient(target, ceremony, new Date(now.getTime() + 60_000), approved);
    store.requireTrustedExportRecipient(target);
    const changed = clone(BundleRecipientSchema, target);
    changed.recipientPublicKey = sha256("recipient-B");
    expect(() => store.requireTrustedExportRecipient(changed)).toThrow("fingerprint");
    store.revokeExportRecipient(target.recipientKeyFingerprintSha256, approved);
    expect(() => store.requireTrustedExportRecipient(target)).toThrow("not trusted");
    expect(authorizations.map(({ action }) => action)).toEqual([
      "trust-bundle-recipient", "revoke-bundle-recipient",
    ]);
    expect(Buffer.from(authorizations[0]!.subject).equals(authorizations[1]!.subject)).toBe(false);
    store.close();
  });

  test("persists only opaque local recipient handles and fails closed on provider loss", () => {
    const { path, provider, open } = setup();
    let store = open();
    const local = store.provisionLocalRecipientKey(approved);
    const descriptor = store.localRecipientKey(
      local.hpkeSuiteRef, local.recipientKeyFingerprintSha256,
    )!;
    expect(descriptor.handle).toBe("test-recipient-1");
    store.close();
    for (const secret of provider.privateMaterial) {
      expect(readFileSync(path).includes(secret)).toBe(false);
    }

    store = open();
    expect(store.localRecipientKey(local.hpkeSuiteRef, local.recipientKeyFingerprintSha256)?.handle)
      .toBe(descriptor.handle);
    store.close();
    provider.forget(descriptor.handle);
    expect(() => open()).toThrow("handle is missing");
  });

  test("retries an interrupted recipient-key retirement before exposing the store", () => {
    const { provider, open } = setup();
    let store = open();
    const local = store.provisionLocalRecipientKey(approved);
    const descriptor = store.localRecipientKey(
      local.hpkeSuiteRef, local.recipientKeyFingerprintSha256,
    )!;
    provider.failNextDestroy = true;
    expect(() => store.retireLocalRecipientKey(
      local.recipientKeyFingerprintSha256, approved,
    )).toThrow("injected recipient-key deletion failure");
    expect(store.localRecipientKey(local.hpkeSuiteRef, local.recipientKeyFingerprintSha256))
      .toBeUndefined();
    store.close();

    store = open();
    expect(provider.descriptor(descriptor.handle)).toBeUndefined();
    expect(store.localRecipientKey(local.hpkeSuiteRef, local.recipientKeyFingerprintSha256))
      .toBeUndefined();
    store.close();
  });

  test("retains only signature-verified bounded signer candidates through approval and revoke", () => {
    const { open } = setup();
    let store = open();
    const candidate = bundleSignerCandidate(parsedFixture());
    expect(store.isTrustedSigner(candidate)).toBe(false);
    store.rememberUntrustedSigner(candidate);
    expect(store.pendingSignerCount()).toBe(1);
    expect(() => store.rememberUntrustedSigner({} as never)).toThrow("not signature verified");
    const fingerprint = parsedFixture().signingKeyFingerprint;
    expect(() => store.approvePendingSigner(
      fingerprint, undefined, { authorizationReference: "denied" },
    )).toThrow("not authorized");
    store.approvePendingSigner(fingerprint, undefined, approved);
    expect(store.pendingSignerCount()).toBe(0);
    expect(store.isTrustedSigner(candidate)).toBe(true);
    store.close();

    store = open();
    expect(store.isTrustedSigner(candidate)).toBe(true);
    store.revokeTrustedSigner(fingerprint, approved);
    expect(store.isTrustedSigner(candidate)).toBe(false);
    store.close();
  });

  test("enforces deterministic pending-candidate expiry", () => {
    const { open, setClock } = setup({ maxCandidates: 1 });
    const store = open();
    const candidate = bundleSignerCandidate(parsedFixture());
    store.rememberUntrustedSigner(candidate);
    store.rememberUntrustedSigner(candidate);
    expect(store.pendingSignerCount()).toBe(1);
    setClock(new Date(now.getTime() + 15 * 60_000));
    expect(store.pendingSignerCount()).toBe(0);
    expect(store.integrityCheck()).toBe("ok");
    store.close();
  });
});

function encodeVarint(value: number): Uint8Array {
  const result: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    result.push(byte);
  } while (value !== 0);
  return Uint8Array.from(result);
}

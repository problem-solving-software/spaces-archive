import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PurposeBoundEncryptionKeySchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { BASELINE_BUNDLE_HPKE_SUITE } from "../../shared/ts/bundle-recipient-fingerprint.ts";
import { NOISE_PAIRING_SUITE, pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import {
  MemoryHostKeyProvider,
  approved,
  configuration,
  initialize,
  securityPath,
  signingPair,
  transportTestTimestamp,
  transportTestUid,
} from "./durable-host-security-helpers.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";

function client(identity: ReturnType<typeof initialize>, noise: Uint8Array) {
  const authentication = signingPair();
  const encryption = create(PurposeBoundEncryptionKeySchema, {
    purpose: ClientKeyPurpose.NOISE_STATIC,
    suiteRef: NOISE_PAIRING_SUITE,
    publicKey: noise,
  });
  encryption.fingerprintSha256 = pairingEncryptionKeyFingerprint(encryption);
  return create(ClientSchema, {
    clientUid: transportTestUid("clt", 9801), hostUid: identity.hostUid,
    displayName: "Noise phone", platformRef: "ios", principalUid: identity.localOwnerPrincipal.principalUid,
    participantUid: identity.localOwnerParticipant.participantUid, kind: ClientKind.IPHONE,
    pairedAt: transportTestTimestamp(), pairingTranscriptSha256: new Uint8Array(32).fill(4),
    signingKeys: [create(PurposeBoundSigningKeySchema, {
      key: authentication.publicKey, purpose: ClientKeyPurpose.AUTHENTICATION,
      fingerprintSha256: publicSigningKeyFingerprint(authentication.publicKey),
    })], encryptionKeys: [encryption],
  });
}

describe("validated Client Noise-static projection", () => {
  test("returns the registered declaration and refuses missing or revoked Clients", () => {
    const store = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
    try {
      const identity = initialize(store, signingPair().publicKey);
      const registered = client(identity, new Uint8Array(32).fill(7));
      store.registerApprovedClient(registered, approved);
      expect(store.clientNoiseStaticKey(registered.clientUid)).toEqual(registered.encryptionKeys[0]);
      expect(store.clientNoiseStaticKey(transportTestUid("clt", 9802))).toBeUndefined();
      store.revokeApprovedClient(registered.clientUid, approved);
      expect(store.clientNoiseStaticKey(registered.clientUid)).toBeUndefined();
    } finally { store.close(); }
  });

  test("refuses malformed or wrong-purpose stored encryption declarations", () => {
    const store = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
    try {
      const identity = initialize(store, signingPair().publicKey);
      const malformed = client(identity, new Uint8Array(32).fill(8));
      const encryption = malformed.encryptionKeys[0];
      if (encryption === undefined) throw new Error("test encryption key missing");
      encryption.fingerprintSha256 = new Uint8Array(32);
      store.registerApprovedClient(malformed, approved);
      expect(() => store.clientNoiseStaticKey(malformed.clientUid)).toThrow("Noise key is invalid");
    } finally { store.close(); }
  });

  test("refuses a stored encryption declaration with the wrong purpose", () => {
    const store = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
    try {
      const identity = initialize(store, signingPair().publicKey);
      const wrongPurpose = client(identity, new Uint8Array(32).fill(9));
      const encryption = wrongPurpose.encryptionKeys[0];
      if (encryption === undefined) throw new Error("test encryption key missing");
      encryption.purpose = ClientKeyPurpose.BUNDLE_RECIPIENT;
      encryption.suiteRef = BASELINE_BUNDLE_HPKE_SUITE;
      encryption.fingerprintSha256 = pairingEncryptionKeyFingerprint(encryption);
      expect(() => store.registerApprovedClient(wrongPurpose, approved)).not.toThrow();
      expect(() => store.clientNoiseStaticKey(wrongPurpose.clientUid)).toThrow("Noise key is invalid");
    } finally { store.close(); }
  });
});

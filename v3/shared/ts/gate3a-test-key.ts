import { createPrivateKey } from "node:crypto";

// RFC 8032 test-vector seed, scoped exclusively to the non-production Gate 3A harness.
// It is public fixture material, never an application credential.
const PKCS8_PREFIX = "302e020100300506032b657004220420";
const TEST_SEED = "9d61b19deffd5a60ba844af492ec2cc4" +
  "4449c5697b326919703bac031cae7f60";

export const gate3aTestPrivateKey = createPrivateKey({
  key: Buffer.from(PKCS8_PREFIX + TEST_SEED, "hex"),
  format: "der",
  type: "pkcs8",
});

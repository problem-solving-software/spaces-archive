import { expect, test } from "bun:test";
import { createNativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";

const owner = "pri_0198f100-0000-7000-8000-000000000001";
const grantUid = "grt_0198f300000070008000000000000001";
const request = {
  principalUid: owner,
  sessionUid: "ses_0198f100-0000-7000-8000-000000000002",
  requestSha256: new Uint8Array(32),
  capability: "profile.harness" as const,
  level: "execute" as const,
  hostWide: true as const,
};

test("returns the exact live governing Grant UID and rejects wrong scope/owner", async () => {
  const adapter = createNativeHarnessAuthorizationAdapter({
    ownerPrincipalUid: owner,
    evaluate: (input) => input.principalUid === owner
      ? { grant: "allow" as const, governingGrantUid: grantUid }
      : { grant: "deny" as const },
  });
  await expect(adapter.evaluateExecute(request)).resolves.toMatchObject({ grant: "allow", governingGrantUid: grantUid });
  await expect(adapter.evaluateExecute({ ...request, principalUid: "pri_0198f100-0000-7000-8000-000000000003" })).resolves.toEqual({ grant: "deny" });
  await expect(adapter.evaluateExecute({ ...request, level: "read" as never })).resolves.toEqual({ grant: "deny" });
});

test("rejects missing, malformed, expired, and revoked Grant decisions", async () => {
  for (const result of [
    { grant: "allow" as const },
    { grant: "allow" as const, governingGrantUid: "grt_bad" },
    { grant: "deny" as const },
  ]) {
    const adapter = createNativeHarnessAuthorizationAdapter({ ownerPrincipalUid: owner, evaluate: () => result });
    await expect(adapter.evaluateExecute(request)).resolves.toEqual({ grant: "deny" });
  }
});

test("Begin binds the authenticated local owner before live evaluation while Cancel uses the initiator", async () => {
  let evaluations = 0;
  const adapter = createNativeHarnessAuthorizationAdapter({
    ownerPrincipalUid: owner,
    evaluate: () => {
      evaluations += 1;
      return { grant: "allow" as const, governingGrantUid: grantUid };
    },
  });
  const nonOwnerRequest = {
    ...request,
    principalUid: "pri_0198f100-0000-7000-8000-000000000003",
  };

  await expect(adapter.evaluateBegin(nonOwnerRequest)).resolves.toEqual({ grant: "deny" });
  expect(evaluations).toBe(0);
  await expect(adapter.evaluateCancel(nonOwnerRequest)).resolves.toEqual({
    grant: "allow",
    governingGrantUid: grantUid,
  });
  expect(evaluations).toBe(1);
});

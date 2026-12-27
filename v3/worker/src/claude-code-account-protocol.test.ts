import { expect, test } from "bun:test";
import { decodeClaudeCodeAccountStatus } from "./claude-code-account-protocol.ts";

const present = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
  email: "private@example.test", orgId: "private-org", orgName: "Private org", subscriptionType: "max" };
const absent = { loggedIn: false, authMethod: "none", apiProvider: "firstParty" };
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

test("projects pinned subscription account truth without private metadata", () => {
  expect(decodeClaudeCodeAccountStatus(bytes(present), 0)).toEqual({ accountPresent: true });
  expect(decodeClaudeCodeAccountStatus(bytes(absent), 1)).toEqual({ accountPresent: false });
});

test("rejects exit/status contradictions and unsupported authentication", () => {
  for (const [value, exit] of [[present, 1], [absent, 0], [{ ...present, authMethod: "api_key" }, 0],
    [{ ...present, apiProvider: "bedrock" }, 0], [{ ...absent, email: "private" }, 1]] as const) {
    expect(() => decodeClaudeCodeAccountStatus(bytes(value), exit)).toThrow("CLAUDE_ACCOUNT_STATUS_UNAVAILABLE");
  }
});

test("rejects malformed, credential-bearing, duplicated or oversized output without echoing it", () => {
  const malformed = [bytes({ ...present, token: "secret" }), bytes({ ...present, loggedIn: "true" }),
    bytes({ ...present, email: null }), bytes({ ...present, orgName: "x".repeat(4097) }),
    new TextEncoder().encode(JSON.stringify(present).replace('{"loggedIn":true', '{"loggedIn":false,"loggedIn":true')),
    new Uint8Array([255]), new Uint8Array(16385), bytes(null)];
  for (const value of malformed) {
    try { decodeClaudeCodeAccountStatus(value, 0); throw new Error("unexpected success"); }
    catch (error) { expect((error as Error).message).toBe("CLAUDE_ACCOUNT_STATUS_UNAVAILABLE"); }
  }
});

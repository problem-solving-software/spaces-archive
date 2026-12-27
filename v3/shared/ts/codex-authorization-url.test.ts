import { expect, test } from "bun:test";
import { canonicalClaudeCodeAuthorizationUrl, canonicalCodexAuthorizationUrl, CLAUDE_CODE_AUTHORIZATION_ORIGIN } from "./codex-authorization-url.ts";

type AuthorizationUrlFixture = {
  readonly origins: readonly string[];
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
  readonly sizeBoundaries: {
    readonly acceptedBytes: number;
    readonly rejectedBytes: number;
  };
};

const fixture = await Bun.file(
  new URL("../../conformance/fixtures/v1/codex-authorization-url.json", import.meta.url),
).json() as AuthorizationUrlFixture;

const encodedControlScalars = [
  ...Array.from({ length: 0x20 }, (_, code) => `%${code.toString(16).padStart(2, "0").toUpperCase()}`),
  "%7F",
  "%E2%80%A8",
  "%E2%80%A9",
];

test("rejects percent-encoded controls in path, query, and fragment", () => {
  const locations = [
    (encoded: string) => `https://auth.openai.com/${encoded}`,
    (encoded: string) => `https://auth.openai.com/?state=${encoded}`,
    (encoded: string) => `https://auth.openai.com/#${encoded}`,
  ];

  for (const encoded of encodedControlScalars) {
    for (const makeUrl of locations) {
      expect(() => canonicalCodexAuthorizationUrl(makeUrl(encoded))).toThrow(
        "invalid Codex authorization URL",
      );
    }
  }
});

test("rejects raw U+2028 and U+2029 in path, query, and fragment", () => {
  const locations = [
    (scalar: string) => `https://auth.openai.com/${scalar}`,
    (scalar: string) => `https://auth.openai.com/?state=${scalar}`,
    (scalar: string) => `https://auth.openai.com/#${scalar}`,
  ];

  for (const scalar of ["\u2028", "\u2029"]) {
    for (const makeUrl of locations) {
      expect(() => canonicalCodexAuthorizationUrl(makeUrl(scalar))).toThrow(
        "invalid Codex authorization URL",
      );
    }
  }
});

test("matches the shared Codex authorization URL conformance fixture", () => {
  expect(fixture.origins).toEqual(["https://auth.openai.com", "https://chatgpt.com"]);
  for (const url of fixture.accepted) {
    expect(canonicalCodexAuthorizationUrl(url)).toBe(url);
  }
  for (const url of fixture.rejected) {
    expect(() => canonicalCodexAuthorizationUrl(url)).toThrow(
      "invalid Codex authorization URL",
    );
  }
});

test("enforces the shared fixture byte boundaries and returns original bytes", () => {
  const prefix = "https://auth.openai.com/";
  const accepted = `${prefix}${"a".repeat(fixture.sizeBoundaries.acceptedBytes - new TextEncoder().encode(prefix).byteLength)}`;
  const rejected = `${prefix}${"a".repeat(fixture.sizeBoundaries.rejectedBytes - new TextEncoder().encode(prefix).byteLength)}`;
  expect(new TextEncoder().encode(accepted).byteLength).toBe(fixture.sizeBoundaries.acceptedBytes);
  expect(new TextEncoder().encode(rejected).byteLength).toBe(fixture.sizeBoundaries.rejectedBytes);
  expect(canonicalCodexAuthorizationUrl(accepted)).toBe(accepted);
  expect(() => canonicalCodexAuthorizationUrl(rejected)).toThrow("invalid Codex authorization URL");
});

test("keeps Claude and Codex authorization origins disjoint", () => {
  const claude = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback";
  expect(canonicalClaudeCodeAuthorizationUrl(claude)).toBe(claude);
  expect(() => canonicalCodexAuthorizationUrl(claude)).toThrow();
  expect(() => canonicalClaudeCodeAuthorizationUrl("https://auth.openai.com/authorize")).toThrow();
  expect(() => canonicalClaudeCodeAuthorizationUrl("https://platform.claude.com/oauth/code/callback")).toThrow("invalid Claude Code authorization URL");
});

test("applies the same lexical rules and byte boundary to the Claude origin", () => {
  for (const url of fixture.accepted) {
    const suffix = url.replace(/^https:\/\/(?:auth\.openai\.com|chatgpt\.com)\//u, "");
    expect(canonicalClaudeCodeAuthorizationUrl(`${CLAUDE_CODE_AUTHORIZATION_ORIGIN}${suffix}`)).toBe(
      `${CLAUDE_CODE_AUTHORIZATION_ORIGIN}${suffix}`,
    );
  }
  for (const url of fixture.rejected) {
    const prefix = ["https://auth.openai.com/", "https://chatgpt.com/"]
      .find((candidate) => url.startsWith(candidate));
    if (prefix === undefined) continue; // Origin attacks are covered separately.
    const adapted = `${CLAUDE_CODE_AUTHORIZATION_ORIGIN}${url.slice(prefix.length)}`;
    expect(() => canonicalClaudeCodeAuthorizationUrl(adapted)).toThrow("invalid Claude Code authorization URL");
  }
  const accepted = `${CLAUDE_CODE_AUTHORIZATION_ORIGIN}${"a".repeat(fixture.sizeBoundaries.acceptedBytes - new TextEncoder().encode(CLAUDE_CODE_AUTHORIZATION_ORIGIN).byteLength)}`;
  const rejected = `${CLAUDE_CODE_AUTHORIZATION_ORIGIN}${"a".repeat(fixture.sizeBoundaries.rejectedBytes - new TextEncoder().encode(CLAUDE_CODE_AUTHORIZATION_ORIGIN).byteLength)}`;
  expect(canonicalClaudeCodeAuthorizationUrl(accepted)).toBe(accepted);
  expect(() => canonicalClaudeCodeAuthorizationUrl(rejected)).toThrow("invalid Claude Code authorization URL");
});

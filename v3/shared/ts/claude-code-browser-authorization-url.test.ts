import { expect, test } from "bun:test";
import { canonicalClaudeCodeBrowserAuthorizationUrl } from "./claude-code-browser-authorization-url.ts";

const prefix = "https://claude.com/cai/oauth/authorize";
const request = (redirect: string) => `${prefix}?redirect_uri=${encodeURIComponent(redirect)}&state=synthetic-state`;

test("retains original browser-request bytes at valid explicit port boundaries", () => {
  for (const port of [1, 54321, 65535]) {
    const url = request(`http://localhost:${port}/callback`);
    expect(canonicalClaudeCodeBrowserAuthorizationUrl(url)).toBe(url);
  }
});

test("rejects the observed manual redirect and ambiguous callback destinations", () => {
  for (const redirect of [
    "https://platform.claude.com/oauth/code/callback",
    "http://localhost/callback", "http://localhost:0/callback",
    "http://localhost:01/callback", "http://localhost:65536/callback",
    "http://127.0.0.1:54321/callback", "http://localhost.evil.test:54321/callback",
    "http://user@localhost:54321/callback", "https://localhost:54321/callback",
    "http://localhost:54321/callback/", "http://localhost:54321/callback?x=1",
    "http://localhost:54321/callback#fragment", "http://LOCALHOST:54321/callback",
  ]) expect(() => canonicalClaudeCodeBrowserAuthorizationUrl(request(redirect))).toThrow();
});

test("rejects ambiguous authorization requests without weakening origin and lexical checks", () => {
  const valid = request("http://localhost:54321/callback");
  for (const url of [
    prefix, `${prefix}?state=synthetic`, `${valid}&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback`,
    `${valid}#`, `${valid}#fragment`, valid.replace("/cai/oauth/authorize", "/other"),
    valid.replace("claude.com", "chatgpt.com"), valid.replace("%3A", "%3a"),
    valid.replace("localhost", "%6Cocalhost"), `${valid}&state=%00`,
  ]) expect(() => canonicalClaudeCodeBrowserAuthorizationUrl(url)).toThrow();
});

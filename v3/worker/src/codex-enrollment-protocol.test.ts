import { describe, expect, test } from "bun:test";
import {
  CODEX_LOGIN_MODE,
  decodeAccountRead,
  decodeAccountUpdated,
  decodeLoginCompleted,
  decodeLoginStart,
  encodeAccountReadRequest,
  encodeLoginCancelRequest,
  encodeLoginStartRequest,
  EnrollmentProtocolError,
} from "./codex-enrollment-protocol.ts";

describe("typed account enrollment protocol", () => {
  test("decodes an authenticated account without exposing provider identifiers", () => {
    expect(decodeAccountRead({
      account: { type: "chatgpt", email: "owner@example.test", planType: "plus" },
      requiresOpenaiAuth: true,
    })).toEqual({
      account: { type: "chatgpt", email: "owner@example.test", planType: "plus" },
      requiresOpenaiAuth: true,
    });
  });

  test("normalizes omitted nullable alpha.5 account metadata", () => {
    expect(decodeAccountRead({ requiresOpenaiAuth: false })).toEqual({ account: null, requiresOpenaiAuth: false });
    expect(decodeAccountUpdated({})).toEqual({ authMode: null, planType: null });
    expect(decodeLoginCompleted({ loginId: "login", success: true })).toEqual({ loginId: "login", success: true });
    expect(decodeLoginCompleted({ loginId: "login", success: true, onboardingEntrypoint: null })).toEqual({ loginId: "login", success: true });
    expect(decodeLoginCompleted({ loginId: "login", success: true, onboardingEntrypoint: "life_sciences" })).toEqual({ loginId: "login", success: true });
  });

  test("encodes only the fixed browser-login request shapes", () => {
    expect(encodeAccountReadRequest()).toEqual({ refreshToken: false });
    expect(encodeLoginStartRequest()).toEqual({ type: "chatgpt" });
    expect(CODEX_LOGIN_MODE).toBe("auth.host_login");
    expect(encodeLoginCancelRequest("login-private")).toEqual({
      loginId: "login-private",
    });
  });

  test("decodes a bounded HTTPS browser URL and keeps the login id private to the adapter", () => {
    expect(decodeLoginStart({
      type: "chatgpt",
      loginId: "login-private",
      authUrl: "https://chatgpt.com/callback?state=opaque",
    })).toEqual({
      loginId: "login-private",
      authorizationUrl: "https://chatgpt.com/callback?state=opaque",
    });
  });

  test("rejects explicit default ports instead of normalizing them", () => {
    expect(() => decodeLoginStart({
      type: "chatgpt",
      loginId: "login-private",
      authUrl: "https://chatgpt.com:443/callback?state=opaque",
    })).toThrow(EnrollmentProtocolError);
  });

  test.each([
    ["bad id", { type: "chatgpt", loginId: "", authUrl: "https://chatgpt.com" }],
    ["http URL", { type: "chatgpt", loginId: "login", authUrl: "http://chatgpt.com" }],
    ["untrusted HTTPS origin", { type: "chatgpt", loginId: "login", authUrl: "https://chatgpt.com.evil.test/login" }],
    ["non-default HTTPS port", { type: "chatgpt", loginId: "login", authUrl: "https://chatgpt.com:8443/login" }],
    ["userinfo URL", { type: "chatgpt", loginId: "login", authUrl: "https://user:pass@chatgpt.com/login" }],
    ["control character", { type: "chatgpt", loginId: "login", authUrl: "https://chatgpt.com/login\u0001" }],
    ["encoded fragment control", { type: "chatgpt", loginId: "login", authUrl: "https://chatgpt.com/login#state%01" }],
    ["encoded fragment line separator", { type: "chatgpt", loginId: "login", authUrl: "https://chatgpt.com/login#state%E2%80%A8" }],
    ["oversized URL", { type: "chatgpt", loginId: "login", authUrl: `https://chatgpt.com/${"x".repeat(4096)}` }],
    ["device-code variant", { type: "chatgptDeviceCode", loginId: "login", verificationUrl: "https://auth.openai.com", userCode: "ABCD" }],
    ["credential field", { type: "chatgpt", loginId: "login", authUrl: "https://chatgpt.com", accessToken: "secret" }],
  ])("rejects %s before producing public output", (_name, value) => {
    expect(() => decodeLoginStart(value)).toThrow(EnrollmentProtocolError);
  });

  test("decodes matching completion and account-updated notifications", () => {
    expect(decodeLoginCompleted({ loginId: "login-private", success: true, error: null })).toEqual({
      loginId: "login-private",
      success: true,
    });
    expect(decodeAccountUpdated({ authMode: "chatgpt", planType: "plus" })).toEqual({
      authMode: "chatgpt",
      planType: "plus",
    });
  });

  test.each([
    ["control email", { account: { type: "chatgpt", email: "owner\n@example.test", planType: "plus" }, requiresOpenaiAuth: true }],
    ["oversized plan", { account: { type: "chatgpt", email: null, planType: "x".repeat(257) }, requiresOpenaiAuth: true }],
    ["control update plan", { authMode: "chatgpt", planType: "plus\u0000" }],
  ])("rejects unbounded display input: %s", (_name, value) => {
    const decoder = _name === "control update plan" ? decodeAccountUpdated : decodeAccountRead;
    expect(() => decoder(value)).toThrow(EnrollmentProtocolError);
  });

  test.each([
    ["duplicate-shaped credential", { loginId: "login", success: true, error: null, token: "secret" }],
    ["unknown auth mode", { authMode: "apiKey", planType: null }],
    ["malformed completion", { loginId: "login", success: "true", error: null }],
    ["unknown onboarding metadata", { loginId: "login", success: true, onboardingEntrypoint: "other" }],
    ["malformed onboarding metadata", { loginId: "login", success: true, onboardingEntrypoint: 7 }],
    ["credential onboarding metadata", { loginId: "login", success: true, onboardingEntrypoint: "token" }],
    ["null login id", { loginId: null, success: true }],
    ["missing login id", { success: true }],
    ["unknown account metadata", { account: { type: "chatgpt", email: null, extra: true }, requiresOpenaiAuth: false }],
    ["missing account plan", { account: { type: "chatgpt", email: null }, requiresOpenaiAuth: false }],
    ["null account plan", { account: { type: "chatgpt", email: null, planType: null }, requiresOpenaiAuth: false }],
    ["empty account plan", { account: { type: "chatgpt", email: null, planType: "" }, requiresOpenaiAuth: false }],
  ])("rejects malformed or credential-bearing notification: %s", (_name, value) => {
    const decoder = _name === "unknown auth mode" ? decodeAccountUpdated
      : _name.includes("account") ? decodeAccountRead : decodeLoginCompleted;
    expect(() => decoder(value)).toThrow(EnrollmentProtocolError);
  });

  test("rejects unknown account metadata with an otherwise valid account", () => {
    expect(() => decodeAccountRead({
      account: { type: "chatgpt", email: null, planType: "plus", extra: true },
      requiresOpenaiAuth: false,
    })).toThrow(EnrollmentProtocolError);
  });

  test.each([
    ["unknown auth mode", { authMode: "api_key", planType: null }],
    ["malformed plan type", { authMode: null, planType: 7 }],
    ["credential plan", { authMode: null, planType: "refresh_token" }],
  ])("rejects unsupported account-updated metadata: %s", (_name, value) => {
    expect(() => decodeAccountUpdated(value)).toThrow(EnrollmentProtocolError);
  });
});

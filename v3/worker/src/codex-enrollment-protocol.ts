import {
  canonicalCodexAuthorizationUrl,
  CODEX_AUTHORIZATION_HOSTS,
  CODEX_AUTHORIZATION_URL_MAX_BYTES,
} from "../../shared/ts/codex-authorization-url.ts";

/**
 * Closed, display-safe slice of the provider account protocol used by the
 * enrollment worker.  Provider-native values are deliberately decoded into
 * small internal records before they reach the session or Host boundary.
 */

export const CODEX_HARNESS_REF = "openai.codex-app-server" as const;
export const CODEX_LOGIN_MODE = "auth.host_login" as const;
export const MAXIMUM_AUTHENTICATION_REF_BYTES = 128;
export const MAXIMUM_AUTHORIZATION_URL_BYTES = CODEX_AUTHORIZATION_URL_MAX_BYTES;
export const MAXIMUM_DISPLAY_TEXT_BYTES = 256;
export const ALLOWED_AUTHORIZATION_HOSTS = CODEX_AUTHORIZATION_HOSTS;

const textEncoder = new TextEncoder();

export type EnrollmentProtocolErrorCode =
  | "ENROLLMENT_PROTOCOL_MALFORMED"
  | "ENROLLMENT_PROTOCOL_UNKNOWN_VARIANT"
  | "ENROLLMENT_PROTOCOL_CREDENTIAL"
  | "ENROLLMENT_AUTHORIZATION_URL_INVALID"
  | "ENROLLMENT_LOGIN_ID_INVALID";

export class EnrollmentProtocolError extends Error {
  constructor(readonly code: EnrollmentProtocolErrorCode) {
    super(code);
    this.name = "EnrollmentProtocolError";
  }
}

export interface DisplayAccount {
  readonly type: "chatgpt";
  readonly email: string | null;
  readonly planType: string;
}

export interface AccountRead {
  readonly account: DisplayAccount | null;
  readonly requiresOpenaiAuth: boolean;
}

export interface LoginStart {
  /** Worker-private. Never copy into a public snapshot. */
  readonly loginId: string;
  readonly authorizationUrl: string;
}

export interface LoginCompleted {
  readonly loginId: string;
  readonly success: boolean;
}

export interface AccountUpdated {
  readonly authMode: "chatgpt" | null;
  readonly planType: string | null;
}

export interface LoginCancel {
  readonly status: "canceled" | "notFound";
}

export type EnrollmentNotification =
  | { readonly method: "account/login/completed"; readonly value: LoginCompleted }
  | { readonly method: "account/updated"; readonly value: AccountUpdated };

export function encodeAccountReadRequest(): { readonly refreshToken: false } {
  return { refreshToken: false };
}

export function encodeLoginStartRequest(): { readonly type: "chatgpt" } {
  return { type: "chatgpt" };
}

export function encodeLoginCancelRequest(loginId: string): { readonly loginId: string } {
  requireLoginId(loginId);
  return { loginId };
}

export function decodeAccountRead(value: unknown): AccountRead {
  const record = requiredRecord(value);
  if (Object.keys(record).some((key) => !["account", "requiresOpenaiAuth"].includes(key))
      || !Object.hasOwn(record, "requiresOpenaiAuth")) malformed();
  if (typeof record.requiresOpenaiAuth !== "boolean") malformed();
  if (!Object.hasOwn(record, "account") || record.account === null) {
    return { account: null, requiresOpenaiAuth: record.requiresOpenaiAuth };
  }
  const account = requiredRecord(record.account);
  requireKeys(account, ["type", "email", "planType"]);
  if (account.type !== "chatgpt") unknownVariant();
  if (account.email !== null && typeof account.email !== "string") malformed();
  if (typeof account.email === "string") boundedDisplayText(account.email);
  if (typeof account.planType !== "string" || account.planType.length === 0) malformed();
  boundedDisplayText(account.planType);
  return {
    account: {
      type: "chatgpt",
      email: account.email as string | null,
      planType: account.planType,
    },
    requiresOpenaiAuth: record.requiresOpenaiAuth,
  };
}

export function decodeLoginStart(value: unknown): LoginStart {
  const record = requiredRecord(value);
  requireKeys(record, ["type", "loginId", "authUrl"]);
  if (record.type !== "chatgpt") unknownVariant();
  if (typeof record.loginId !== "string") malformed();
  requireLoginId(record.loginId);
  if (typeof record.authUrl !== "string") malformed();
  const authorizationUrl = boundedHttpsUrl(record.authUrl);
  return { loginId: record.loginId, authorizationUrl };
}

export function decodeLoginCompleted(value: unknown): LoginCompleted {
  const record = requiredRecord(value);
  if (Object.keys(record).some((key) => !["loginId", "success", "error", "onboardingEntrypoint"].includes(key))
      || !Object.hasOwn(record, "loginId") || !Object.hasOwn(record, "success")) malformed();
  if (typeof record.loginId !== "string") malformed();
  requireLoginId(record.loginId);
  if (typeof record.success !== "boolean") malformed();
  if (record.error !== undefined && record.error !== null && typeof record.error !== "string") malformed();
  // Error text is provider-owned and must not be allowed to carry credentials.
  if (typeof record.error === "string" && looksCredentialBearing(record.error)) credential();
  if (record.onboardingEntrypoint !== undefined && record.onboardingEntrypoint !== null
      && record.onboardingEntrypoint !== "life_sciences") unknownVariant();
  return { loginId: record.loginId, success: record.success };
}

export function decodeAccountUpdated(value: unknown): AccountUpdated {
  const record = requiredRecord(value);
  if (Object.keys(record).some((key) => !["authMode", "planType"].includes(key))) malformed();
  if (record.authMode !== undefined && record.authMode !== null && record.authMode !== "chatgpt") unknownVariant();
  if (record.planType !== undefined && record.planType !== null && typeof record.planType !== "string") malformed();
  if (typeof record.planType === "string" && looksCredentialBearing(record.planType)) credential();
  if (typeof record.planType === "string") boundedDisplayText(record.planType);
  return {
    authMode: (record.authMode as "chatgpt" | null | undefined) ?? null,
    planType: (record.planType as string | null | undefined) ?? null,
  };
}

export function displayAccountName(account: DisplayAccount): string {
  const value = account.email !== null && account.email.length > 0 ? account.email : account.planType;
  boundedDisplayText(value);
  return value;
}

export function decodeLoginCancel(value: unknown): LoginCancel {
  const record = requiredRecord(value);
  requireKeys(record, ["status"]);
  if (record.status !== "canceled" && record.status !== "notFound") unknownVariant();
  return { status: record.status };
}

export function decodeEnrollmentNotification(method: string, value: unknown): EnrollmentNotification {
  if (method === "account/login/completed") {
    return { method, value: decodeLoginCompleted(value) };
  }
  if (method === "account/updated") {
    return { method, value: decodeAccountUpdated(value) };
  }
  unknownVariant();
}

function boundedHttpsUrl(value: string): string {
  try {
    return canonicalCodexAuthorizationUrl(value);
  } catch {
    throw new EnrollmentProtocolError("ENROLLMENT_AUTHORIZATION_URL_INVALID");
  }
}

function boundedDisplayText(value: string): void {
  if (textEncoder.encode(value).byteLength > MAXIMUM_DISPLAY_TEXT_BYTES || hasControlCharacter(value)) malformed();
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0)!;
    return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;
  });
}

function requiredRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) malformed();
  const record = value as Record<string, unknown>;
  if (containsCredentialField(record)) credential();
  return record;
}

function requireKeys(record: Record<string, unknown>, keys: readonly string[]): void {
  const expected = new Set(keys);
  if (Object.keys(record).some((key) => !expected.has(key)) || keys.some((key) => !Object.hasOwn(record, key))) {
    malformed();
  }
}

function containsCredentialField(record: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (looksCredentialBearing(key)) return true;
    if (typeof value === "object" && value !== null) {
      if (Array.isArray(value)) {
        if (value.some((entry) => typeof entry === "object" && entry !== null && containsCredentialField(entry as Record<string, unknown>))) return true;
      } else if (containsCredentialField(value as Record<string, unknown>)) return true;
    }
  }
  return false;
}

function looksCredentialBearing(value: string): boolean {
  return /(?:token|secret|credential|password|api.?key|auth.?token|private.?key|refresh)/iu.test(value);
}

function requireLoginId(value: string): void {
  if (value.length === 0 || value.length > 256 || !/^[A-Za-z0-9._:-]+$/u.test(value)) {
    throw new EnrollmentProtocolError("ENROLLMENT_LOGIN_ID_INVALID");
  }
}

function malformed(): never {
  throw new EnrollmentProtocolError("ENROLLMENT_PROTOCOL_MALFORMED");
}

function unknownVariant(): never {
  throw new EnrollmentProtocolError("ENROLLMENT_PROTOCOL_UNKNOWN_VARIANT");
}

function credential(): never {
  throw new EnrollmentProtocolError("ENROLLMENT_PROTOCOL_CREDENTIAL");
}

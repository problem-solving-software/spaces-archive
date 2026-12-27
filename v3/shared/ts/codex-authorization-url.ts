export const CODEX_AUTHORIZATION_URL_MAX_BYTES = 2_048;
export const CODEX_AUTHORIZATION_HOSTS = Object.freeze([
  "auth.openai.com",
  "chatgpt.com",
] as const);
export const CLAUDE_CODE_AUTHORIZATION_ORIGIN = "https://claude.com/";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const HEX = /^[0-9A-F]$/u;

/** Canonical Apple-v1 Codex login URL decision shared by Host and Worker. */
export function canonicalCodexAuthorizationUrl(value: unknown): string {
  return canonicalAuthorizationUrl(value, CODEX_AUTHORIZATION_HOSTS.map((host) => `https://${host}/`), "Codex");
}

/** Canonical Apple-v1 Claude Code login URL decision; its origin is separate from Codex. */
export function canonicalClaudeCodeAuthorizationUrl(value: unknown): string {
  return canonicalAuthorizationUrl(value, [CLAUDE_CODE_AUTHORIZATION_ORIGIN], "Claude Code");
}

function canonicalAuthorizationUrl(
  value: unknown,
  prefixes: readonly string[],
  providerLabel: string,
): string {
  if (typeof value !== "string") invalid(providerLabel);
  const valueBytes = encoder.encode(value);
  if (valueBytes.byteLength > CODEX_AUTHORIZATION_URL_MAX_BYTES) invalid(providerLabel);

  const prefix = prefixes
    .find((candidate) => value.startsWith(candidate));
  if (prefix === undefined) invalid(providerLabel);

  const remainder = value.slice(prefix.length);
  const hashIndex = remainder.indexOf("#");
  const beforeFragment = hashIndex === -1 ? remainder : remainder.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : remainder.slice(hashIndex + 1);
  if (fragment.includes("#")) invalid(providerLabel);

  const queryIndex = beforeFragment.indexOf("?");
  const path = queryIndex === -1 ? beforeFragment : beforeFragment.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : beforeFragment.slice(queryIndex + 1);

  const decodedPath = decodeComponent(path, "path", providerLabel);
  decodeComponent(query, "query", providerLabel);
  decodeComponent(fragment, "fragment", providerLabel);
  if (decodedPath.split("/").some((segment) => segment === "." || segment === "..")) invalid(providerLabel);
  return value;
}

function decodeComponent(value: string, component: "path" | "query" | "fragment", providerLabel: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === "%") {
      const high = value[index + 1];
      const low = value[index + 2];
      if (high === undefined || low === undefined || !HEX.test(high) || !HEX.test(low)) invalid(providerLabel);
      const byte = Number.parseInt(`${high}${low}`, 16);
      if (isUnreserved(byte)) invalid(providerLabel);
      bytes.push(byte);
      index += 2;
      continue;
    }
    const code = character.codePointAt(0)!;
    if (code > 0x7f || !isRawAllowed(code, component)) invalid(providerLabel);
    bytes.push(code);
  }

  let decoded: string;
  try {
    decoded = decoder.decode(Uint8Array.from(bytes));
  } catch {
    invalid(providerLabel);
  }
  if ([...decoded].some((character) => {
    const code = character.codePointAt(0)!;
    return code <= 0x1f || code >= 0x7f && code <= 0x9f || code === 0x2028 || code === 0x2029;
  })) invalid(providerLabel);
  return decoded;
}

function isRawAllowed(code: number, component: "path" | "query" | "fragment"): boolean {
  if (isUnreserved(code) || isSubDelim(code) || code === 0x3a || code === 0x40 || code === 0x2f) return true;
  return (component === "query" || component === "fragment") && code === 0x3f;
}

function isUnreserved(code: number): boolean {
  return code >= 0x41 && code <= 0x5a || code >= 0x61 && code <= 0x7a ||
    code >= 0x30 && code <= 0x39 || code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e;
}

function isSubDelim(code: number): boolean {
  return [0x21, 0x24, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x3b, 0x3d].includes(code);
}

function invalid(providerLabel: string): never {
  throw new TypeError(`invalid ${providerLabel} authorization URL`);
}

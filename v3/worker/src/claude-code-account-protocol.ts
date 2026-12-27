import { parseStrictJsonBytes } from "./codex-schema-canonicalization.ts";

const encoder = new TextEncoder();
const maximumOutputBytes = 16_384;
const baseKeys = ["loggedIn", "authMethod", "apiProvider"];
const subscriptionKeys = [...baseKeys, "email", "orgId", "orgName", "subscriptionType"];

/** Pinned Claude 2.1.236 output only. Callers still own sealed spawn and positive reap. */
export function decodeClaudeCodeAccountStatus(
  stdout: Uint8Array, exitCode: number,
): { readonly accountPresent: boolean } {
  try {
    if (stdout.byteLength === 0 || stdout.byteLength > maximumOutputBytes) throw new Error();
    const value = parseStrictJsonBytes(stdout);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    const record = value as Record<string, unknown>;
    if (typeof record.loggedIn !== "boolean" || record.apiProvider !== "firstParty") throw new Error();
    const keys = record.loggedIn ? subscriptionKeys : baseKeys;
    if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) throw new Error();
    if (!record.loggedIn) {
      if (record.authMethod !== "none" || exitCode !== 1) throw new Error();
      return { accountPresent: false };
    }
    if (record.authMethod !== "claude.ai" || exitCode !== 0) throw new Error();
    for (const key of ["email", "orgId", "orgName", "subscriptionType"]) {
      const field = record[key];
      if (typeof field !== "string" || field.length === 0 || encoder.encode(field).length > 4096 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(field)) throw new Error();
    }
    // These fields are validated but never retained or projected to Host account health.
    return { accountPresent: true };
  } catch {
    // Provider output and parser causes can contain account identifiers: never attach them.
    throw new Error("CLAUDE_ACCOUNT_STATUS_UNAVAILABLE");
  }
}

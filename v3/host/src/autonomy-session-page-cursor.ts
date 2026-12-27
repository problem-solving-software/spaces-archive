export const AUTONOMY_SESSION_CURSOR_PLAINTEXT_BYTES = 512;
export const MAX_AUTONOMY_SESSION_CURSOR_ENVELOPE_BYTES =
  12 + 16 + AUTONOMY_SESSION_CURSOR_PLAINTEXT_BYTES;

/**
 * Safe placeholder for durable one-row response admission.
 *
 * The v1 cursor codec encrypts a fixed-size plaintext with a 12-byte nonce and
 * 16-byte AES-GCM tag. The resulting envelope is rendered as unpadded base64url.
 * `A` needs no JSON escaping, so this value conservatively sizes every emitted
 * cursor while keeping durable admission coupled to the Router codec constants.
 */
export const MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN = "A".repeat(
  Buffer.alloc(MAX_AUTONOMY_SESSION_CURSOR_ENVELOPE_BYTES)
    .toString("base64url").length,
);

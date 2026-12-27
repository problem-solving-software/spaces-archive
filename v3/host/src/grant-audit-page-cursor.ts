export const GRANT_AUDIT_CURSOR_PLAINTEXT_BYTES = 512;
export const MAX_GRANT_AUDIT_CURSOR_ENVELOPE_BYTES =
  12 + 16 + GRANT_AUDIT_CURSOR_PLAINTEXT_BYTES;

/**
 * Conservative fixed-size token used when durable audit truth is admitted.
 *
 * The Router encrypts a fixed 512-byte plaintext with a 12-byte nonce and a
 * 16-byte AES-GCM tag, then renders the envelope as unpadded base64url.
 */
export const MAXIMUM_GRANT_AUDIT_PAGE_CURSOR_TOKEN = "A".repeat(
  Buffer.alloc(MAX_GRANT_AUDIT_CURSOR_ENVELOPE_BYTES)
    .toString("base64url").length,
);

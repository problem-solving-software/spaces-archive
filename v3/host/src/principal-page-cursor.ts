export const PRINCIPAL_CURSOR_PLAINTEXT_BYTES = 384;
export const MAX_PRINCIPAL_CURSOR_ENVELOPE_BYTES =
  12 + 16 + PRINCIPAL_CURSOR_PLAINTEXT_BYTES;

/** Conservative fixed-size token used for retained one-row frame admission. */
export const MAXIMUM_PRINCIPAL_PAGE_CURSOR_TOKEN = "A".repeat(
  Buffer.alloc(MAX_PRINCIPAL_CURSOR_ENVELOPE_BYTES)
    .toString("base64url").length,
);

import type { BundleRecipientKeyProvider } from "./durable-bundle-security.ts";

declare const contentKeyBrand: unique symbol;
export type BundleContentKeyHandle = string & { readonly [contentKeyBrand]: true };

/** Raw recipient-private and content-key bytes never cross this boundary. */
export interface BundleEnvelopeKeyProvider extends BundleRecipientKeyProvider {
  createContentKey(): BundleContentKeyHandle;
  randomNoncePrefix(): Uint8Array;
  wrapContentKey(
    contentKey: BundleContentKeyHandle,
    recipientPublicKey: Uint8Array,
    info: Uint8Array,
    aad: Uint8Array,
  ): { encapsulatedKey: Uint8Array; wrappedContentKey: Uint8Array };
  unwrapContentKey(
    recipientPrivateHandle: string,
    encapsulatedKey: Uint8Array,
    wrappedContentKey: Uint8Array,
    info: Uint8Array,
    aad: Uint8Array,
  ): BundleContentKeyHandle;
  sealChunk(
    contentKey: BundleContentKeyHandle,
    nonce: Uint8Array,
    aad: Uint8Array,
    plaintext: Uint8Array,
  ): Uint8Array;
  openChunk(
    contentKey: BundleContentKeyHandle,
    nonce: Uint8Array,
    aad: Uint8Array,
    ciphertext: Uint8Array,
  ): Uint8Array;
  destroyContentKey(handle: BundleContentKeyHandle): void;
}

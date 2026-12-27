export class NativeHostBridgeError extends Error {
  constructor(
    readonly kind:
      | "closed"
      | "malformed"
      | "protocol"
      | "not-found"
      | "invalid"
      | "unavailable"
      | "provider-failure"
      | "native-addon",
    options?: ErrorOptions,
  ) {
    super(`native Host bridge ${kind}`, options);
  }
}

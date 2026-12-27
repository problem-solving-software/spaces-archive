export type HostListenerBindReason = "unknown" | "EACCES" | "EPERM" | "EADDRINUSE";

export class HostListenerBindError extends Error {
  constructor(
    readonly reason: HostListenerBindReason,
    options?: { readonly cause?: unknown },
  ) {
    super("Host listener bind failed", options);
    this.name = "HostListenerBindError";
  }
}

export function hostListenerBindError(error: unknown): HostListenerBindError {
  let code: unknown;
  try {
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      const descriptor = Object.getOwnPropertyDescriptor(error, "code");
      code = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
    }
  } catch {
    code = undefined;
  }
  const reason = code === "EACCES" || code === "EPERM" || code === "EADDRINUSE" ? code : "unknown";
  return new HostListenerBindError(reason, { cause: error });
}

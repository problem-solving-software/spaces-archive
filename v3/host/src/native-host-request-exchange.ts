import {
  equalBytes,
  NativeHostBridgeError,
  NativeHostBridgeKind,
  NativeHostBridgeOperation,
  NativeHostBridgeRequestSequence,
  NativeHostBridgeStatus,
} from "./native-host-bridge-protocol.ts";
import { readFrame, readFrameAsync, writeFrame, writeFrameAsync } from "./native-host-bridge-transport.ts";

export interface NativeHostRequestExchangeContext {
  readonly descriptor: number;
  readonly launchNonce: Uint8Array;
  readonly sequence: NativeHostBridgeRequestSequence;
  readonly closed: () => boolean;
  readonly ready: () => boolean;
  readonly close: (error?: NativeHostBridgeError) => void;
  readonly protocolFailure: () => never;
}

function providerError(status: NativeHostBridgeStatus, body: Uint8Array): NativeHostBridgeError | undefined {
  if (status === NativeHostBridgeStatus.OK) return undefined;
  if (body.byteLength !== 0) throw new NativeHostBridgeError("protocol");
  switch (status) {
    case NativeHostBridgeStatus.NOT_FOUND: return new NativeHostBridgeError("not-found");
    case NativeHostBridgeStatus.INVALID: return new NativeHostBridgeError("invalid");
    case NativeHostBridgeStatus.UNAVAILABLE: return new NativeHostBridgeError("unavailable");
    case NativeHostBridgeStatus.FAILURE: return new NativeHostBridgeError("provider-failure");
    default: throw new NativeHostBridgeError("protocol");
  }
}

function validateResponse(context: NativeHostRequestExchangeContext, response: Awaited<ReturnType<typeof readFrame>>, operation: NativeHostBridgeOperation, requestId: bigint): Uint8Array {
  if (response.kind !== NativeHostBridgeKind.RESPONSE || !equalBytes(response.launchNonce, context.launchNonce) ||
      response.requestId !== requestId || response.operation !== operation) return context.protocolFailure();
  const error = providerError(response.status, response.body);
  if (error !== undefined) throw error;
  return response.body;
}

export function requestOn(context: NativeHostRequestExchangeContext, operation: NativeHostBridgeOperation, body: Uint8Array<ArrayBufferLike>): Uint8Array {
  if (context.closed()) throw new NativeHostBridgeError("closed");
  if (operation === NativeHostBridgeOperation.NONE) throw new NativeHostBridgeError("invalid");
  if (context.ready() && operation === NativeHostBridgeOperation.ASSERT_OWNERSHIP) return context.protocolFailure();
  let requestId: bigint;
  try { requestId = context.sequence.take(); } catch { return context.protocolFailure(); }
  try {
    writeFrame(context.descriptor, { kind: NativeHostBridgeKind.REQUEST, launchNonce: context.launchNonce,
      requestId, operation, status: NativeHostBridgeStatus.OK, body });
    return validateResponse(context, readFrame(context.descriptor), operation, requestId);
  } catch (error) {
    if (error instanceof NativeHostBridgeError && ["not-found", "invalid", "unavailable", "provider-failure"].includes(error.kind)) throw error;
    context.close(); throw error;
  }
}

export async function requestOnAsync(context: NativeHostRequestExchangeContext, operation: NativeHostBridgeOperation, body: Uint8Array<ArrayBufferLike>): Promise<Uint8Array> {
  if (context.closed()) throw new NativeHostBridgeError("closed");
  if (operation === NativeHostBridgeOperation.NONE) throw new NativeHostBridgeError("invalid");
  let requestId: bigint;
  try { requestId = context.sequence.take(); } catch { return context.protocolFailure(); }
  try {
    await writeFrameAsync(context.descriptor, { kind: NativeHostBridgeKind.REQUEST, launchNonce: context.launchNonce,
      requestId, operation, status: NativeHostBridgeStatus.OK, body });
    return validateResponse(context, await readFrameAsync(context.descriptor), operation, requestId);
  } catch (error) {
    if (error instanceof NativeHostBridgeError && ["not-found", "invalid", "unavailable", "provider-failure"].includes(error.kind)) throw error;
    const failure = error instanceof NativeHostBridgeError ? error : new NativeHostBridgeError("closed", { cause: error });
    context.close(failure); throw failure;
  }
}

import { NativePairingRuntime } from './native-pairing-runtime.ts';
import { NativePairingHTTPSListener } from './native-pairing-https-listener.ts';
import { NativeNoiseApplicationRoutes } from './native-noise-application-routes.ts';
import { NativeHostNoiseSessionClient } from './native-host-noise-session.ts';
import { createNativeRemoteSessionFactory } from './native-remote-session-factory.ts';
import type { DurableHostSecurityStore } from './durable-host-security.ts';
import type { NativeHostBridgeClient } from './native-host-bridge-client.ts';

/** Native phone services share the protected tunnel listener and recovered conversation router. */
export function createNativePhoneRuntime(options: {
  runtimeDirectory: string; security: DurableHostSecurityStore; bridge: NativeHostBridgeClient;
  unavailable: () => void;
}) {
  const { security, bridge } = options;
  const remoteSessions = createNativeRemoteSessionFactory();
  let listener: NativePairingHTTPSListener;
  const pairing = new NativePairingRuntime({ bridge, identity: () => security.identity(),
    prepareNoiseKey: () => security._prepareHostNoiseFromNative(bridge),
    loadNoiseKey: uid => security._loadPinnedHostNoiseFromNative(bridge, uid),
    submitClaim: (request, begins, channelRef) => security._submitPairingClaimFromBegin(request, begins, channelRef),
    finalizeClaim: request => security.finalizeApprovedPairing(request),
    approveClaim: (request, context) => security._approvePairingFromNative(request, context),
    disconnect: (authority, begins) => security._disconnectPairingFromNative(authority, begins),
    failed: () => bridge.close(),
    canBegin: () => listener.running,
    stopped: () => listener.stop(),
  });
  listener = new NativePairingHTTPSListener({ runtimeDirectory: options.runtimeDirectory,
    createHandler: origin => pairing.createHTTPHandler(origin),
    createApplication: origin => new NativeNoiseApplicationRoutes({ origin,
      client: uid => security.clientNoiseBinding(uid), native: new NativeHostNoiseSessionClient(bridge),
      createInner: socket => remoteSessions.create(socket),
    }),
    unavailable: options.unavailable,
  });
  return { pairing, listener, remoteSessions };
}

import type { NativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";
import type { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";
import type { HarnessServiceRuntimeOptions } from "./harness-service-runtime-types.ts";

/** Shared owner/grant/presence policy; provider state and execution readiness remain separate. */
export function nativeHarnessServiceAuthorization(options: {
  readonly hostUid: string;
  readonly ownerPrincipalUid: string;
  readonly bridge: Pick<NativeHostEnrollmentBridge, "consumePresence">;
  readonly authorization?: NativeHarnessAuthorizationAdapter;
  readonly invalidateExecutionAuthorization: () => void;
}): Pick<HarnessServiceRuntimeOptions, "authorizeRead" | "authorizeBegin" | "authorizeCancel"> {
  return {
      authorizeRead: (input) => ({
        grant: input.principalUid === options.ownerPrincipalUid ? "allow" : "deny",
      }),
      authorizeBegin: async (input) => {
        const authorization = options.authorization;
        if (authorization === undefined) {
          return {
            grant: "deny" as const,
            localOwner: false,
            freshPresence: false,
          };
        }
        const evaluated = await authorization.evaluateBegin({
          principalUid: input.principalUid,
          sessionUid: input.sessionUid,
          ...(input.clientUid === undefined ? {} : { clientUid: input.clientUid }),
          requestSha256: input.requestSha256,
          capability: "profile.harness",
          level: "execute",
          hostWide: true,
        });
        if (evaluated.grant !== "allow" || evaluated.governingGrantUid === undefined) {
          options.invalidateExecutionAuthorization();
          return { grant: "deny" as const, localOwner: false, freshPresence: false };
        }
        try {
          await options.bridge.consumePresence({
            hostUid: options.hostUid,
            principalUid: input.principalUid,
            sessionUid: input.sessionUid,
            ...(input.clientUid === undefined ? {} : { clientUid: input.clientUid }),
            requestSha256: input.requestSha256,
          });
        } catch (error) {
          options.invalidateExecutionAuthorization();
          throw error;
        }
        return {
          grant: "allow" as const,
          localOwner: input.principalUid === options.ownerPrincipalUid,
          freshPresence: true,
          localOwnerPrincipalUid: options.ownerPrincipalUid,
          governingGrantUid: evaluated.governingGrantUid,
          ...(evaluated.authorizationMethodRef === undefined
            ? {}
            : { authorizationMethodRef: evaluated.authorizationMethodRef }),
        };
      },
      authorizeCancel: async (input) => {
        const evaluated = options.authorization === undefined
          ? { grant: "deny" as const }
          : await options.authorization.evaluateCancel({
            principalUid: input.principalUid,
            sessionUid: input.sessionUid,
            ...(input.clientUid === undefined ? {} : { clientUid: input.clientUid }),
            requestSha256: input.requestSha256,
            capability: "profile.harness",
            level: "execute",
            hostWide: true,
          });
        if (evaluated.grant !== "allow" || evaluated.governingGrantUid === undefined) {
          options.invalidateExecutionAuthorization();
          return { grant: "deny" as const, localOwner: false, freshPresence: false };
        }
        return {
          grant: "allow" as const,
          localOwner: input.principalUid === options.ownerPrincipalUid,
          freshPresence: false,
          localOwnerPrincipalUid: options.ownerPrincipalUid,
        };
      },
  };
}

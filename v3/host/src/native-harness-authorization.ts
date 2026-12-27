export interface NativeHarnessExecuteAuthorizationRequest {
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly requestSha256: Uint8Array;
  readonly capability: "profile.harness";
  readonly level: "execute";
  readonly hostWide: true;
}

export interface NativeHarnessExecuteAuthorization {
  readonly grant: "allow" | "deny";
  readonly governingGrantUid?: string;
  readonly authorizationMethodRef?: string;
}

export interface NativeHarnessAuthorizationAdapter {
  evaluateExecute(
    request: NativeHarnessExecuteAuthorizationRequest,
  ): NativeHarnessExecuteAuthorization | Promise<NativeHarnessExecuteAuthorization>;
  evaluateBegin(
    request: NativeHarnessExecuteAuthorizationRequest,
  ): NativeHarnessExecuteAuthorization | Promise<NativeHarnessExecuteAuthorization>;
  evaluateCancel(
    request: NativeHarnessExecuteAuthorizationRequest,
  ): NativeHarnessExecuteAuthorization | Promise<NativeHarnessExecuteAuthorization>;
  subscribeCutoffs?: (onCutoff: (grantUid: string) => void) => () => void;
}

const GRANT_UID = /^grt_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;

/** Adapter wrapper that keeps the ordinary live Grant evaluation context closed. */
export function createNativeHarnessAuthorizationAdapter(options: {
  readonly ownerPrincipalUid: string;
  readonly evaluate: (
    request: NativeHarnessExecuteAuthorizationRequest,
  ) => NativeHarnessExecuteAuthorization | Promise<NativeHarnessExecuteAuthorization>;
  readonly subscribeCutoffs?: NativeHarnessAuthorizationAdapter["subscribeCutoffs"];
}): NativeHarnessAuthorizationAdapter {
  const evaluateExecute = async (
    request: NativeHarnessExecuteAuthorizationRequest,
  ): Promise<NativeHarnessExecuteAuthorization> => {
    if (request.capability !== "profile.harness" || request.level !== "execute" ||
      request.hostWide !== true) {
      return { grant: "deny" };
    }
    const result = await options.evaluate({ ...request, requestSha256: request.requestSha256.slice() });
    if (result.grant === "allow" &&
      (result.governingGrantUid === undefined || !GRANT_UID.test(result.governingGrantUid))) {
      return { grant: "deny" };
    }
    if (result.grant === "deny" && result.governingGrantUid !== undefined) {
      return { grant: "deny" };
    }
    return result;
  };
  return {
    evaluateExecute,
    evaluateBegin: async (request) => request.principalUid === options.ownerPrincipalUid
      ? evaluateExecute(request)
      : { grant: "deny" },
    evaluateCancel: evaluateExecute,
    ...(options.subscribeCutoffs === undefined ? {} : { subscribeCutoffs: options.subscribeCutoffs }),
  };
}

import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import type {
  HarnessReadAuthorizationRequest,
  HarnessAllowedAdmission,
  HarnessRuntimeAdmission,
  HarnessServiceRuntimeOptions,
} from "./harness-service-runtime-types.ts";

export function authorizeHarnessRead(
  authorize: HarnessServiceRuntimeOptions["authorizeRead"],
  input: Omit<HarnessReadAuthorizationRequest, "capability" | "level" | "hostWide">,
): boolean {
  try {
    return authorize({
      ...input,
      capability: "profile.harness",
      level: "read",
      hostWide: true,
    }).grant === "allow";
  } catch {
    return false;
  }
}

export async function authorizeHarnessBegin(input: {
  readonly store: DurableHarnessEnrollmentStore;
  readonly authorize: HarnessServiceRuntimeOptions["authorizeBegin"];
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly method: string;
  readonly requestSha256: Uint8Array;
  readonly consumedAtMilliseconds: number;
  readonly grantIsLive: (grantUid: string) => boolean;
}): Promise<HarnessAllowedAdmission> {
  let admission: HarnessRuntimeAdmission;
  try {
    admission = await input.authorize({
      principalUid: input.principalUid,
      sessionUid: input.sessionUid,
      ...(input.clientUid === undefined ? {} : { clientUid: input.clientUid }),
      requestSha256: input.requestSha256.slice(),
    });
  } catch {
    input.store.appendAudit({
      principalUid: input.principalUid,
      sessionUid: input.sessionUid,
      ...(input.clientUid === undefined ? {} : { clientUid: input.clientUid }),
      method: input.method,
      requestSha256: input.requestSha256,
      authorizationMethodRef: "authorization.unavailable/1",
      decisionRef: "deny",
      consumedAtMilliseconds: input.consumedAtMilliseconds,
    });
    throw new Error("Harness authorization unavailable");
  }
  const governingGrantUid = admission.governingGrantUid;
  const governingGrantLive = typeof governingGrantUid === "string" &&
    /^grt_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(governingGrantUid) &&
    input.grantIsLive(governingGrantUid);
  const allowed = admission.localOwner && admission.freshPresence && admission.grant === "allow" &&
    governingGrantLive;
  input.store.appendAudit({
    principalUid: input.principalUid,
    sessionUid: input.sessionUid,
    ...(input.clientUid === undefined ? {} : { clientUid: input.clientUid }),
    method: input.method,
    requestSha256: input.requestSha256,
    authorizationMethodRef: admission.authorizationMethodRef ?? "authorization.denied/1",
    decisionRef: allowed ? "allow" : "deny",
    consumedAtMilliseconds: input.consumedAtMilliseconds,
  });
  if (!allowed) throw new Error("Harness authorization denied");
  return admission as HarnessAllowedAdmission;
}

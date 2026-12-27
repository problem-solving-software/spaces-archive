import {
  dispositionForHostMethod,
  type HostMethodCapabilityDisposition,
} from "./host-method-capability-policy.ts";

export {
  dispositionForHostMethod,
  type HostMethodCapabilityDisposition,
};

export function capabilityDenialForHostMethod(
  method: string,
  hasCapability: (name: string, version: number) => boolean,
): string | undefined {
  const disposition = dispositionForHostMethod(method);
  switch (disposition[0]) {
    case "control":
      return undefined;
    case "capability":
      return hasCapability(disposition[1], disposition[2])
        ? undefined
        : `${disposition[1]}/${disposition[2]} was not granted`;
    case "private":
    case "unavailable":
    case "deny":
      return "Host method is unavailable on this route";
  }
}

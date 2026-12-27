import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";

/** No generic callback can substitute for the single recovered security/ledger owner. */
export function grantAuthorityCoordinator(ctx: hcxCtx): DurablePrincipalAuthorizationCoordinator | undefined {
  const controller = ctx.configuration.grantCreationController;
  if (
    !(controller instanceof DurablePrincipalAuthorizationCoordinator) ||
    !controller.coordinatesRepository(ctx.configuration.repository) ||
    !controller.coordinatesTrustStore(ctx.configuration.trustStore) ||
    controller !== ctx.configuration.principalReadController ||
    controller !== ctx.configuration.grantAskAnswerController
  ) return undefined;
  return controller;
}

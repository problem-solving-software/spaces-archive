import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  DurableGrantExpiryResult,
  DurableStreamBoundary,
  DurableWorkActor,
} from "./durable-space-ledger.ts";
import type { HostGrantExpiryController } from "./hrouter-group1.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";
import { protocolError } from "./host-router-support.ts";

type GrantAuthorityCoordinator = NonNullable<
  ReturnType<typeof grantAuthorityCoordinator>
>;
type Authorization = ReturnType<
  GrantAuthorityCoordinator["authorizeGrantAuditSubscription"]
>;

export type GrantAuditSubscriptionPrepare = {
  readonly case: "allowed";
  readonly boundary: DurableStreamBoundary;
  readonly grantExpiry: DurableGrantExpiryResult;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly afterResponse: () => void;
} | ({
  readonly case: "denied";
  readonly denial: Extract<Authorization, { readonly case: "denied" }>["denial"];
  readonly grantExpiry: DurableGrantExpiryResult;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly afterResponse: () => void;
} | {
  readonly case: "failed";
  readonly error: ProtocolError;
  readonly grantExpiry?: DurableGrantExpiryResult;
  readonly grantAuditEnvelopes?: readonly EventEnvelope[];
  readonly afterResponse?: () => void;
});

export function prepareGrantAuditSubscription(
  ctx: hcxCtx,
  actor: DurableWorkActor,
): GrantAuditSubscriptionPrepare {
  const coordinator = grantAuthorityCoordinator(ctx);
  const expiryController = ctx.configuration.grantExpiryController;
  if (coordinator === undefined || expiryController === undefined) {
    return {
      case: "failed",
      error: protocolError(
        ErrorCode.CAPABILITY_UNAVAILABLE,
        "Grant-audit subscription authoritative runtime is unavailable",
      ),
    };
  }
  const authorization = coordinator.authorizeGrantAuditSubscription(actor);
  expiryController.adoptGrantExpiry(authorization.grantExpiry);
  const afterResponse = () => {
    void deliverExpiry(expiryController, authorization.grantExpiry);
  };
  if (authorization.case === "denied") {
    return {
      case: "denied",
      denial: authorization.denial,
      grantExpiry: authorization.grantExpiry,
      grantAuditEnvelopes: authorization.grantAuditEnvelopes,
      afterResponse,
    };
  }
  try {
    const boundary = ctx.configuration.repository.grantAuditStreamBoundary(
      ctx.hello.hostUid,
    );
    return {
      case: "allowed",
      boundary,
      grantExpiry: authorization.grantExpiry,
      grantAuditEnvelopes: authorization.grantAuditEnvelopes,
      afterResponse,
    };
  } catch (error) {
    return {
      case: "failed",
      error: protocolError(
        ErrorCode.FAILED_PRECONDITION,
        error instanceof Error ? error.message : "Grant-audit stream is unavailable",
      ),
      grantExpiry: authorization.grantExpiry,
      grantAuditEnvelopes: authorization.grantAuditEnvelopes,
      afterResponse,
    };
  }
}

async function deliverExpiry(
  controller: HostGrantExpiryController,
  result: DurableGrantExpiryResult,
): Promise<void> {
  try {
    await controller.deliverGrantExpiry(result);
  } catch {
    // Expiry delivery is best effort after the response boundary.
  }
}

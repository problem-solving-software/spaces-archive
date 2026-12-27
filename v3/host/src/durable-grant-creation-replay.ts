import { HARNESS_PERMISSION_CREATE_METHOD, isHarnessExecutionGrant } from "./harness-permission-guards.ts";
import { Database } from "bun:sqlite";
import { fromBinary } from "@bufbuild/protobuf";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  bytesEqual,
  decodeStoredCanonical,
  normalizeCreateGrantRequest,
  requireTypedUID,
  requireUID,
} from "./durable-space-ledger-support.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { idempotencyRow } from "./durable-space-ledger-kernel.ts";
import type {
  CreateGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  DurableGrantCreationOutcome,
  DurableWorkActor,
} from "./durable-space-ledger.ts";
import { CREATE_GRANT_METHOD } from "./durable-space-ledger.ts";

export function ledgerReplayCreateGrantEnforcement(
  database: Database,
  request: CreateGrantRequest,
  actor: DurableWorkActor,
  method: typeof CREATE_GRANT_METHOD | typeof HARNESS_PERMISSION_CREATE_METHOD = CREATE_GRANT_METHOD,
): DurableGrantCreationOutcome | undefined {
  requireTypedUID(actor.principalUid, "pri", "Grant actor principal_uid");
  requireTypedUID(actor.participantUid, "prt", "Grant actor participant_uid");
  requireUID(request.idempotencyKey, "CreateGrant idempotency_key");
  const normalized = normalizeCreateGrantRequest(request);
  const requestBytes = canonicalProtoBytes(CreateGrantRequestSchema, normalized);
  const existing = idempotencyRow(database, {
    principalUid: actor.principalUid,
    method,
    key: request.idempotencyKey,
    requestBytes,
  });
  if (existing === null) return undefined;
  if (!bytesEqual(existing.request, requestBytes)) {
    throw new DurableLedgerInvariantError(
      "idempotency key was already used with a different request");
  }
  if (existing.result_type === CreateGrantResponseSchema.typeName) {
    const response = fromBinary(CreateGrantResponseSchema, existing.result);
    if (method === HARNESS_PERMISSION_CREATE_METHOD &&
      (!response.grant || !isHarnessExecutionGrant(response.grant, actor.principalUid))) {
      throw new DurableLedgerInvariantError("Stored Grant is outside the harness permission profile");
    }
    return {
      case: "created",
      result: {
        response,
        replayed: true,
        created: false,
        grantAuditEnvelopes: [],
      },
    };
  }
  if (existing.result_type === ErrorSchema.typeName) {
    const error = decodeStoredCanonical(
      ErrorSchema,
      existing.result,
      "stored CreateGrant denial Error is invalid");
    const detail = error.details.length === 1 ? error.details[0] : undefined;
    if (
      error.code !== ErrorCode.PERMISSION_DENIED ||
      error.message !== "grant denied" ||
      error.retryable ||
      detail?.typeUrl !== `type.googleapis.com/${GrantDenialSchema.typeName}`
    ) {
      throw new DurableLedgerInvariantError(
        "stored CreateGrant denial Error is invalid");
    }
    const denial = decodeStoredCanonical(
      GrantDenialSchema,
      detail.value,
      "stored CreateGrant GrantDenial is invalid");
    const validDenyCause = [
      EvaluateGrantResponse_DenyCause.HARD_BLOCKED,
      EvaluateGrantResponse_DenyCause.EXPLICIT,
      EvaluateGrantResponse_DenyCause.DEFAULT,
    ].includes(denial.denyCause);
    const validDecision = denial.decision === GrantDecision.DENY
      ? validDenyCause
      : denial.decision === GrantDecision.PROMPT &&
        denial.denyCause === EvaluateGrantResponse_DenyCause.UNSPECIFIED;
    if (
      denial.capability !== "core.grants/1" ||
      denial.requestedLevel !== GrantLevel.WRITE ||
      !validDecision ||
      denial.askUid !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "stored CreateGrant GrantDenial is invalid");
    }
    return {
      case: "denied",
      error,
      denial,
      replayed: true,
      grantAuditEnvelopes: [],
    };
  }
  throw new DurableLedgerInvariantError(
    "stored CreateGrant idempotency result type is invalid");
}

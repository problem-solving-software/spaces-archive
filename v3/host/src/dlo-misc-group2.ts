/**
 * Re-export barrel: dlo-misc-group2.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  accountTerminalAgentTurnUsageInsideTransaction,
  decodeUsageAccountingReadRow,
  recordAutonomySessionActivityInsideTransaction,
  requireAutonomySessionReadFrameCapacity,
} from "./z-dlo-misc-group2-group0.ts";
export {
  requireBundleStaging,
  requireMatchingIdempotency,
  requireNoLiveProducers,
  requirePrincipalAuthorizationAtHeadInsideTransaction,
} from "./z-dlo-misc-group2-group1.ts";

export {
  Database,
} from "bun:sqlite";
export {
  clone,
  create,
  fromBinary,
} from "@bufbuild/protobuf";
export {
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type Turn,
  type TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AskSchema,
  AskState,
  AutonomyActivityKind,
  type AutonomySession,
  AutonomySessionSchema,
  AutonomySessionEndedSchema,
  AutonomySessionActivityRecordedSchema,
  AutonomyState,
  DispatchSchema,
  GrantAuditEventSchema,
  TurnSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  type AgentSession,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  AgentSessionSchema,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  type EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  type UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
export {
  type BundleStagingStore,
} from "./bundle-staging.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
export {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
export {
  type UsageAccountingReadRow,
  addTurnUsage,
  autonomySessionEffectiveDeadline,
  bytesEqual,
  compareTimestamps,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  requireMessage,
  requireText,
  sameTimestampColumns,
  sha256,
  signedEntryValue,
  subtractCumulativeTurnUsage,
  subtractReconciledTurnUsage,
  terminal,
  terminalDispatch,
  turnUsageHasNonzeroValue,
  validateCumulativeTurnUsage,
  validateUsageAttributionForAccounting,
} from "./durable-space-ledger-support.ts";
export {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
export {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
export {
  principalAuthorizationSnapshotAtInsideTransaction,
  grantAuditQueryProjectionInsideTransaction,
  executionLeaseRow,
  readExecutionLeasePricingBinding,
  budgetHasLiveReservationForTurn,
} from "./durable-space-ledger-validators.ts";
export {
  requireGrantAuditQueryRecordFrameCapacity,
} from "./durable-space-ledger-board.ts";
export {
  type SQLiteBlob,
} from "./durable-host-security-utils.ts";
export {
  type AskStorageLimits,
  type DurableIdempotencyKey,
  type DurablePrincipalAuthorizationSnapshot,
} from "./durable-space-ledger.ts";
export {
  MAX_ASSIGNABLE_SEQUENCE,
} from "./durable-space-ledger.ts";
export {
  MAX_UINT64,
} from "./host-router.ts";
export {
  chargeBudgetAttributionInsideTransaction,
  releaseBudgetReservationsForTurnInsideTransaction,
} from "./dlo-budget.ts";
export {
  chargeDispatchAggregateAttributionInsideTransaction,
} from "./dlo-dispatch.ts";
export {
  appendGrantAuditInsideTransaction,
  requireGrantAuditEventFrameCapacity,
} from "./dlo-grant.ts";
export {
  appendUsageAttributionInsideTransaction,
} from "./dlo-misc-group1.ts";
export {
  priceLeaseUsage,
  readMessages,
} from "./dlo-misc-group3.ts";

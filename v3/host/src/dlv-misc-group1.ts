/**
 * Re-export barrel: dlv-misc-group1.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  appendStreamEndInsideTransaction,
  applyProviderAggregateReconciliationInsideTransaction,
  insertAutonomyLeaseAuthorityInsideTransaction,
  insertEntity,
  insertReconciledUsageAccountingEntryInsideTransaction,
  insertUsageAccountingEntryInsideTransaction,
  readJoinedMessages,
  readLedgerEnvelopeAt,
  requireDurableAutonomyAuthoritySourceInsideTransaction,
  updateEntity,
} from "./y-dlv-misc-group1-group0.ts";
export {
  insertThreadVersion,
  readBoardEnvelopeAt,
  requireEntitySpace,
} from "./y-dlv-misc-group1-group1.ts";

export {
  Database,
} from "bun:sqlite";
export {
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
export {
  type DescMessage,
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type Thread,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AutonomySessionSchema,
  AutonomyState,
  BudgetLimitKind,
  ThreadSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  type AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  AgentSessionSchema,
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
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  type VerifiedAutonomyLeaseAuthority,
} from "./autonomy-lease-authority.ts";
export {
  type SignedTurnUsageDelta,
  abs,
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  dispatchAggregateChargeDigest,
  encodeSequence,
  encodeSignedMagnitude,
  providerAggregateAdjustmentDigest,
  requireMessage,
  requireSpace,
  requireText,
  requireUID,
  sha256,
  subtractCumulativeTurnUsage,
  timestamp,
  validateUsageAttributionForAccounting,
} from "./durable-space-ledger-support.ts";
export {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
export {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
export {
  MAX_ASSIGNABLE_SEQUENCE,
  MAX_UINT64,
  type SQLiteBlob,
} from "./durable-space-ledger.ts";

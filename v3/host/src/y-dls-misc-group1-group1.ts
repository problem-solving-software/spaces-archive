

import type {
  Artifact,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";

import {
  timestampScalar,
} from "./dls-misc-group2.ts";

import {
  requireUID,
} from "./y-dls-misc-group1-group0.ts";

export function validateArtifact(artifact: Artifact): void {
  requireUID(artifact.artifactUid, "artifact_uid");
  requireUID(artifact.spaceUid, "Artifact.space_uid");
  requireUID(artifact.createdByParticipantUid, "Artifact.created_by_participant_uid");
  if (
    artifact.kind === ArtifactKind.UNSPECIFIED ||
    artifact.name.length === 0 ||
    artifact.latestVersion !== 0 ||
    artifact.createdAt === undefined ||
    artifact.archivedAt !== undefined
  ) {
    throw new DurableLedgerInvariantError("Artifact create-time fields are invalid");
  }
  timestampScalar(artifact.createdAt, "Artifact.created_at");
}

import type { Timestamp } from "@bufbuild/protobuf/wkt";
import type { ObservedSession } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  projectObservedSessions,
  type ObservedSessionProjection,
} from "./observed-session-projection.ts";

export interface HostObservationReader {
  readonly ownerPrincipalUid: string;
  readRows(): readonly ObservedSession[];
  authenticatedSourceUids(): ReadonlySet<string>;
  socketSourceHealth?(): ReadonlyMap<string, ObservationSocketSourceHealth>;
  /** Notify after committed evidence, revocation, or source-authentication changes. */
  observeChanges?(listener: () => void): () => void;
}

export type ObservationSocketSourceHealth = "attached_daemon" | "spaces_owned" | "unavailable" | "unknown";

export function readObservationSocketSourceHealth(
  reader: HostObservationReader | undefined,
  observationSourceUid: string,
): ObservationSocketSourceHealth {
  return reader?.socketSourceHealth?.().get(observationSourceUid) ?? "unknown";
}

export interface ReadObservedSessionsInput {
  readonly principalUid: string;
  readonly visibleSpaceUids: ReadonlySet<string>;
  readonly now: Timestamp;
  readonly limit?: number;
  readonly authorizeHostWideRead: () => boolean;
}

function emptyProjection(): ObservedSessionProjection {
  return { rows: [], omittedObservedSessionCount: 0, complete: true };
}

export function readObservedSessions(
  reader: HostObservationReader | undefined,
  input: ReadObservedSessionsInput,
): ObservedSessionProjection {
  if (reader === undefined || input.principalUid !== reader.ownerPrincipalUid) {
    return emptyProjection();
  }
  let authorized = false;
  try {
    authorized = input.authorizeHostWideRead();
  } catch {
    return emptyProjection();
  }
  if (!authorized) return emptyProjection();
  return projectObservedSessions({
    rows: reader.readRows(),
    now: input.now,
    authenticatedObservationSourceUids: reader.authenticatedSourceUids(),
    authorized: true,
    visibleSpaceUids: input.visibleSpaceUids,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
}

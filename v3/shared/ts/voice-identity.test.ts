import { describe, expect, test } from "bun:test";
import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";

import {
  BeginPttRequestSchema,
  CommitPttRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceCaptureProvenanceSchema,
  VoiceRouteCandidateSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  canonicalBeginPttRequestBytes,
  canonicalCommitPttRequestBytes,
  canonicalVoiceRouteConfirmation,
  voiceRouteCandidateDigest,
  voiceCaptureIdempotencyKey,
  voiceTranscriptIsEmpty,
} from "./voice-identity.ts";

const CLIENT_UID = "cli_0198c66c212370008000000000000001";
const SPACE_UID = "spc_0198c66c212370008000000000000002";
const THREAD_UID = "thr_0198c66c212370008000000000000003";

function provenance() {
  return create(VoiceCaptureProvenanceSchema, {
    originatingClientUid: CLIENT_UID,
    sourceSurface: VoiceSourceSurface.APP,
    transcriptionEngineRef: "test.engine/1",
  });
}

function route() {
  return create(VoiceRouteSchema, {
    kind: VoiceRouteKind.NOTE,
    spaceUid: SPACE_UID,
    threadUid: THREAD_UID,
  });
}

describe("Voice capture identity", () => {
  test("pins the cross-runtime Voice whitespace registry", () => {
    expect(voiceTranscriptIsEmpty("\u0009\u0085\u2007\u3000\ufeff")).toBe(true);
    expect(voiceTranscriptIsEmpty("")).toBe(true);
    expect(voiceTranscriptIsEmpty("\u180e")).toBe(false);
    expect(voiceTranscriptIsEmpty("spoken")).toBe(false);
  });

  test("canonicalizes BeginPtt and CommitPtt without sharing messages", () => {
    const begin = create(BeginPttRequestSchema, {
      provenance: provenance(),
      explicitRoute: route(),
      captureIdempotencyKey: "capture-1",
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-1",
      finalTranscript: "exact transcript",
      explicitRoute: route(),
      provenance: provenance(),
    });

    const beginBytes = canonicalBeginPttRequestBytes(begin);
    const commitBytes = canonicalCommitPttRequestBytes(commit);
    const changedBegin = clone(BeginPttRequestSchema, begin);
    const changedCommit = clone(CommitPttRequestSchema, commit);
    changedBegin.captureIdempotencyKey = "changed";
    changedCommit.finalTranscript = "changed";

    expect(fromBinary(BeginPttRequestSchema, beginBytes)).toEqual(begin);
    expect(fromBinary(CommitPttRequestSchema, commitBytes)).toEqual(commit);
    expect(canonicalBeginPttRequestBytes(changedBegin)).not.toEqual(beginBytes);
    expect(canonicalCommitPttRequestBytes(changedCommit)).not.toEqual(commitBytes);
  });

  test("strips unknown fields from canonical request identity", () => {
    const begin = create(BeginPttRequestSchema, {
      provenance: provenance(),
      captureIdempotencyKey: "capture-2",
    });
    const known = toBinary(BeginPttRequestSchema, begin);
    const withUnknown = Uint8Array.from([...known, 0xa0, 0x06, 0x01]);
    const decoded = fromBinary(BeginPttRequestSchema, withUnknown);

    expect(canonicalBeginPttRequestBytes(decoded)).toEqual(known);
  });

  test("scopes the durable key by originating Client without ambiguity", () => {
    expect(voiceCaptureIdempotencyKey(CLIENT_UID, "capture-3")).toBe(
      `${CLIENT_UID}\0capture-3`,
    );
    expect(() => voiceCaptureIdempotencyKey("", "capture-3")).toThrow();
    expect(() => voiceCaptureIdempotencyKey(CLIENT_UID, "")).toThrow();
    expect(() => voiceCaptureIdempotencyKey(CLIENT_UID, "bad\0key")).toThrow();
  });

  test("binds candidate identity to the canonical route", () => {
    const note = route();
    const changed = clone(VoiceRouteSchema, note);
    changed.threadUid = "thr_0198c66c212370008000000000000004";

    expect(voiceRouteCandidateDigest(note)).toHaveLength(32);
    expect(voiceRouteCandidateDigest(clone(VoiceRouteSchema, note))).toEqual(
      voiceRouteCandidateDigest(note),
    );
    expect(voiceRouteCandidateDigest(changed)).not.toEqual(
      voiceRouteCandidateDigest(note),
    );
  });

  test("sorts route options by UTF-8 and binds labels and reasons in the set digest", () => {
    const alphaRoute = route();
    const omegaRoute = clone(VoiceRouteSchema, alphaRoute);
    omegaRoute.threadUid = "thr_0198c66c212370008000000000000004";
    const alpha = create(VoiceRouteCandidateSchema, {
      optionKey: "a",
      route: alphaRoute,
      label: "Alpha",
      reason: "first",
      candidateSha256: voiceRouteCandidateDigest(alphaRoute),
    });
    const omega = create(VoiceRouteCandidateSchema, {
      optionKey: "é",
      route: omegaRoute,
      label: "Omega",
      reason: "second",
      candidateSha256: voiceRouteCandidateDigest(omegaRoute),
    });

    const confirmation = canonicalVoiceRouteConfirmation(
      "call_0198c66c212370008000000000000005",
      [omega, alpha],
    );
    expect(confirmation.candidates.map((candidate) => candidate.optionKey))
      .toEqual(["a", "é"]);
    expect(confirmation.candidateSetSha256).toHaveLength(32);
    expect(canonicalVoiceRouteConfirmation(
      confirmation.callUid,
      [alpha, omega],
    )).toEqual(confirmation);

    const relabelled = clone(VoiceRouteCandidateSchema, omega);
    relabelled.label = "Changed";
    expect(canonicalVoiceRouteConfirmation(
      confirmation.callUid,
      [alpha, relabelled],
    ).candidateSetSha256).not.toEqual(confirmation.candidateSetSha256);
    expect(() => canonicalVoiceRouteConfirmation(
      confirmation.callUid,
      [alpha, clone(VoiceRouteCandidateSchema, alpha)],
    )).toThrow("duplicate option_key");
  });
});

import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  AttentionProjectionSchema,
  AttentionSnapshotSchema,
  RecentResultRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import type {
  SubscribeAck,
  SubscribeRequest,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamGap_GapReason,
  StreamGapSchema,
  StreamRefSchema,
  SubscribeAckSchema,
  SubscribeAck_StreamAckSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { FakeHostResources } from "./fake-host-resources.ts";
import {
  CORE_ATTENTION_CAPABILITY,
  deterministicTimestamp,
  protocolError,
} from "./fake-host-session.ts";

export class FakeHostStreams extends FakeHostResources {
  subscribe(request: SubscribeRequest): [SubscribeAck, EventEnvelope[]] {
    const streamAcks = [];
    const replay = [];

    for (const selector of request.streams) {
      const stream = selector.stream;
      if (stream?.kind === StreamKind.ATTENTION) {
        const accepted = stream.scopeUid === this.hello.hostUid &&
          this.negotiatedCapabilities.has(CORE_ATTENTION_CAPABILITY);
        streamAcks.push(create(SubscribeAck_StreamAckSchema, {
          stream: clone(StreamRefSchema, stream),
          accepted,
          ...(accepted
            ? { lastSeq: 1n, retentionFloorSeq: 1n }
            : {
                error: protocolError(
                  stream.scopeUid === this.hello.hostUid
                    ? ErrorCode.PERMISSION_DENIED
                    : ErrorCode.NOT_FOUND,
                  stream.scopeUid === this.hello.hostUid
                    ? "core.attention/1 must be negotiated before subscribing"
                    : "stream does not exist",
                ),
              }),
        }));
        if (accepted) {
          replay.push(this.attentionEnvelope());
        }
        continue;
      }
      const ledger =
        stream?.kind === StreamKind.SPACE_LEDGER
          ? this.ledgers.get(stream.scopeUid)
          : undefined;

      if (stream === undefined || ledger === undefined) {
        streamAcks.push(
          create(SubscribeAck_StreamAckSchema, {
            stream:
              stream === undefined
                ? undefined
                : clone(StreamRefSchema, stream),
            accepted: false,
            error: protocolError(
              ErrorCode.NOT_FOUND,
              "stream does not exist or is unsupported",
            ),
            lastSeq: 0n,
            retentionFloorSeq: 0n,
          }),
        );
        continue;
      }

      const lastSeq = BigInt(ledger.length);
      const retentionFloorSeq =
        lastSeq === 0n
          ? 0n
          : (this.retentionFloors.get(stream.scopeUid) ?? 1n);
      streamAcks.push(
        create(SubscribeAck_StreamAckSchema, {
          stream: clone(StreamRefSchema, stream),
          accepted: true,
          lastSeq,
          retentionFloorSeq,
        }),
      );

      if (selector.start.case === "fromNow" || selector.start.case === undefined) {
        continue;
      }

      const requestedSeq =
        selector.start.case === "fromEarliest"
          ? retentionFloorSeq
          : selector.start.value;
      if (requestedSeq < retentionFloorSeq) {
        replay.push(
          create(EventEnvelopeSchema, {
            stream: clone(StreamRefSchema, stream),
            seq: retentionFloorSeq - 1n,
            emittedAt: deterministicTimestamp(retentionFloorSeq - 1n),
            event: {
              case: "gap",
              value: create(StreamGapSchema, {
                fromSeq: requestedSeq,
                toSeq: retentionFloorSeq - 1n,
                reason: StreamGap_GapReason.RETENTION,
              }),
            },
          }),
        );
      }

      const replayFrom =
        requestedSeq < retentionFloorSeq ? retentionFloorSeq : requestedSeq;
      for (const envelope of ledger) {
        if (envelope.seq >= replayFrom && envelope.seq <= lastSeq) {
          replay.push(clone(EventEnvelopeSchema, envelope));
        }
      }
    }

    return [create(SubscribeAckSchema, { streams: streamAcks }), replay];
  }

  private attentionEnvelope(): EventEnvelope {
    const ordered = this.attentionRecentResults
      .map((fixture) => create(RecentResultRefSchema, {
        dispatchUid: fixture.dispatchUid,
        spaceUid: "spc_conformance",
        threadUid: "thr_conformance",
        status: fixture.status,
        completedAt: clone(TimestampSchema, fixture.completedAt),
        completedSeq: fixture.completedSeq,
      }))
      .sort((left, right) =>
        right.completedAt!.seconds > left.completedAt!.seconds ? 1 :
          right.completedAt!.seconds < left.completedAt!.seconds ? -1 :
            right.completedAt!.nanos - left.completedAt!.nanos ||
              (right.completedSeq > left.completedSeq ? 1 :
                right.completedSeq < left.completedSeq ? -1 :
                  Buffer.compare(
                    Buffer.from(left.dispatchUid, "utf8"),
                    Buffer.from(right.dispatchUid, "utf8"),
                  ))
      );
    const recentResults = ordered.slice(0, this.attentionRecentResultLimit);
    const omittedRecentResultCount = ordered.length - recentResults.length;
    return create(EventEnvelopeSchema, {
      stream: create(StreamRefSchema, {
        kind: StreamKind.ATTENTION,
        scopeUid: this.hello.hostUid,
      }),
      seq: 1n,
      emittedAt: deterministicTimestamp(),
      event: {
        case: "attention",
        value: create(AttentionSnapshotSchema, {
          recentResults,
          projection: create(AttentionProjectionSchema, {
            complete: omittedRecentResultCount === 0,
            omittedRecentResultCount,
          }),
        }),
      },
    });
  }
}

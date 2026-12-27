import { clone, create } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import type { ReadCursor } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { AskState, DispatchStatus, ReadCursorSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { compareUtf8, timestamp } from "./durable-space-ledger-support.ts";
import { compareRecentResults } from "./attention-recent-results.ts";
import { agentPresenceRank, agentPresenceState, attentionEventThreadUid, attentionThreadKey, boundedUint32, capabilityKey, compareTimestampDescending } from "./hrh-misc-group1.ts";
import { CORE_ATTENTION, CORE_ATTENTION_VERSION } from "./hrouter-group1.ts";
import { CORE_CONVERSATION, CORE_CONVERSATION_VERSION } from "./hrouter-misc.ts";
import { GrantLevel as GrantLevelValue } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { collectRecentResults } from "./attention-recent-results.ts";
import { AgentPresenceSchema, AgentPresenceState, AgentSessionActivitySchema, AttentionProjectionSchema, AttentionSnapshotSchema, HumanPresenceSchema, PendingAskRefSchema, ThreadAttentionSchema } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { hcxHasCapability, type hcxCtx } from "./hrouter-connx-group0.ts";
import { readObservedSessions } from "./host-observation-reader.ts";

export function hcxAttentionEnvelope(
  ctx: hcxCtx,
  sequence: bigint,
): EventEnvelope {
    const now = ctx.configuration.clock?.() ?? new Date();
    const snapshotTimestamp = timestamp(now);
    const visibleSpaceUids = new Set<string>();
    if (hcxHasCapability(ctx, CORE_CONVERSATION, CORE_CONVERSATION_VERSION)) {
      for (const space of ctx.configuration.repository.listSpaces()) {
        const result = ctx.configuration.authorization.authorize({
          principalUid: ctx.session!.principal.principalUid,
          participantUid: ctx.session!.participant.participantUid,
          capability: CORE_CONVERSATION,
          level: GrantLevelValue.READ,
          scope: { spaceUid: space.spaceUid },
        });
        if (result.allowed) visibleSpaceUids.add(space.spaceUid);
      }
    }

    const pendingAsks = [];
    const allAgentActivities: Array<{
      readonly participantUid: string;
      readonly activity: MessageShape<typeof AgentSessionActivitySchema>;
    }> = [];
    const activeAgentCountByThread = new Map<string, number>();
    const threadRows: Array<{
      row: MessageShape<typeof ThreadAttentionSchema>;
      cursor?: ReadCursor;
    }> = [];
    const recentResultCandidates = [];
    for (const spaceUid of visibleSpaceUids) {
      const snapshot = ctx.configuration.repository.snapshot(spaceUid);
      for (
        const source of ctx.configuration.repository
          .listAgentSessionAttentionSources(spaceUid)
      ) {
        const state = agentPresenceState(source.agentSession.state);
        if (state === undefined) continue;
        const activity = create(AgentSessionActivitySchema, {
          agentSessionUid: source.agentSession.agentSessionUid,
          state,
          spaceUid: source.agentSession.spaceUid,
          threadUid: source.agentSession.threadUid,
          turnUid: source.turnUid,
          dispatchUid: source.dispatchUid,
          terminalUid: source.agentSession.terminalUid,
          providerSessionRef: source.agentSession.providerSessionRef,
          pendingAskUid: source.pendingAskUid,
          stateChangedAt: source.stateChangedAt,
        });
        allAgentActivities.push({
          participantUid: source.agentSession.participantUid,
          activity,
        });
        if (
          state === AgentPresenceState.WORKING ||
          state === AgentPresenceState.WAITING_ASK
        ) {
          const key = attentionThreadKey(
            activity.spaceUid,
            activity.threadUid);
          activeAgentCountByThread.set(
            key,
            (activeAgentCountByThread.get(key) ?? 0) + 1);
        }
      }
      const replay = ctx.configuration.repository.replay(spaceUid);
      const turns = new Map(snapshot.turns.map((turn) => [turn.turnUid, turn]));
      const dispatches = new Map(snapshot.dispatches.map((dispatch) => [
        dispatch.dispatchUid,
        dispatch,
      ]));
      const asks = new Map(snapshot.asks.map((ask) => [ask.askUid, ask]));
      const cursors = new Map(
        ctx.configuration.repository.listReadCursors(spaceUid)
          .filter((cursor) =>
            cursor.participantUid === ctx.session!.participant.participantUid
          )
          .map((cursor) => [cursor.threadUid, cursor]));
      recentResultCandidates.push(
        ...collectRecentResults(
          replay,
          dispatches,
          cursors,
          snapshotTimestamp,
          Number.MAX_SAFE_INTEGER).results);
      for (const ask of snapshot.asks) {
        if (ask.state !== AskState.PENDING) continue;
        pendingAsks.push(create(PendingAskRefSchema, {
          askUid: ask.askUid,
          spaceUid: ask.spaceUid,
          kind: ask.kind,
          askingParticipantUid: ask.askingParticipantUid,
          expiresAt: ask.expiresAt,
          raisedSeq: ask.raisedSeq,
          threadUid: ask.threadUid,
        }));
      }
      for (const thread of snapshot.threads) {
        const cursor = cursors.get(thread.threadUid);
        let unreadEventCount = 0;
        let lastActivityAt = thread.updatedAt ?? thread.createdAt;
        for (const envelope of replay) {
          if (
            attentionEventThreadUid(envelope, turns, dispatches, asks) !==
              thread.threadUid
          ) continue;
          if (envelope.emittedAt !== undefined) lastActivityAt = envelope.emittedAt;
          if (envelope.seq > (cursor?.seenSeq ?? 0n)) unreadEventCount += 1;
        }
        const pendingAskCount = snapshot.asks.filter((ask) =>
          ask.threadUid === thread.threadUid && ask.state === AskState.PENDING
        ).length;
        const failedDispatchCount = snapshot.dispatches.filter((dispatch) =>
          dispatch.threadUid === thread.threadUid &&
          dispatch.status === DispatchStatus.FAILED
        ).length;
        threadRows.push({
          row: create(ThreadAttentionSchema, {
            threadUid: thread.threadUid,
            spaceUid,
            title: thread.title,
            status: thread.status,
            lastActivityAt,
            unreadEventCount: boundedUint32(unreadEventCount),
            activeAgentCount: boundedUint32(
              activeAgentCountByThread.get(
                attentionThreadKey(spaceUid, thread.threadUid)) ?? 0),
            pendingAskCount: boundedUint32(pendingAskCount),
            failedDispatchCount: boundedUint32(failedDispatchCount),
          }),
          ...(cursor === undefined ? {} : { cursor }),
        });
      }
    }
    pendingAsks.sort((left, right) =>
      compareUtf8(left.spaceUid, right.spaceUid) ||
      compareUtf8(left.threadUid, right.threadUid) ||
      compareUtf8(left.askUid, right.askUid)
    );
    threadRows.sort((left, right) =>
      Number(right.row.pendingAskCount > 0) - Number(left.row.pendingAskCount > 0) ||
      Number(right.row.activeAgentCount > 0) - Number(left.row.activeAgentCount > 0) ||
      Number(right.row.failedDispatchCount > 0) - Number(left.row.failedDispatchCount > 0) ||
      right.row.unreadEventCount - left.row.unreadEventCount ||
      compareTimestampDescending(left.row.lastActivityAt, right.row.lastActivityAt) ||
      compareUtf8(left.row.threadUid, right.row.threadUid)
    );

    const limits = hcxAttentionLimits(ctx);
    recentResultCandidates.sort(compareRecentResults);
    const recentResults = recentResultCandidates.slice(0, limits.recentResults);
    const omittedRecentResultCount =
      recentResultCandidates.length - recentResults.length;
    allAgentActivities.sort((left, right) =>
      agentPresenceRank(left.activity.state) -
        agentPresenceRank(right.activity.state) ||
      compareTimestampDescending(
        left.activity.stateChangedAt,
        right.activity.stateChangedAt) ||
      compareUtf8(
        left.activity.agentSessionUid,
        right.activity.agentSessionUid)
    );
    const sourceActivityCountByParticipant = new Map<string, number>();
    const orderedParticipantUids: string[] = [];
    for (const row of allAgentActivities) {
      if (!sourceActivityCountByParticipant.has(row.participantUid)) {
        orderedParticipantUids.push(row.participantUid);
      }
      sourceActivityCountByParticipant.set(
        row.participantUid,
        (sourceActivityCountByParticipant.get(row.participantUid) ?? 0) + 1);
    }
    const allowedParticipantUids = new Set(
      orderedParticipantUids.slice(0, limits.agents));
    const projectedAgentActivities = allAgentActivities
      .filter(({ participantUid }) =>
        allowedParticipantUids.has(participantUid)
      )
      .slice(0, limits.agentActivities);
    const projectedByParticipant = new Map<
      string,
      MessageShape<typeof AgentSessionActivitySchema>[]
    >();
    for (const { participantUid, activity } of projectedAgentActivities) {
      const activities = projectedByParticipant.get(participantUid) ?? [];
      activities.push(activity);
      projectedByParticipant.set(participantUid, activities);
    }
    const agents = orderedParticipantUids.flatMap((participantUid) => {
      const activities = projectedByParticipant.get(participantUid);
      if (activities === undefined || activities.length === 0) return [];
      const aggregate = activities[0]!;
      const soleSourceActivity =
        sourceActivityCountByParticipant.get(participantUid) === 1;
      return [create(AgentPresenceSchema, {
        participantUid,
        state: aggregate.state,
        stateChangedAt: aggregate.stateChangedAt,
        activities,
        ...(soleSourceActivity
          ? {
            spaceUid: aggregate.spaceUid,
            threadUid: aggregate.threadUid,
            turnUid: aggregate.turnUid,
            dispatchUid: aggregate.dispatchUid,
            terminalUid: aggregate.terminalUid,
            providerSessionRef: aggregate.providerSessionRef,
            pendingAskUid: aggregate.pendingAskUid,
          }
          : {}),
      })];
    });
    const projectedThreads = threadRows.slice(0, limits.threads);
    const allProjectedCursors = projectedThreads.flatMap(({ cursor }) =>
      cursor === undefined ? [] : [clone(ReadCursorSchema, cursor)]
    );
    const readCursors = allProjectedCursors.slice(0, limits.readCursors);
    const visiblePresences = ctx.attention.presences(now).map((presence) => {
      const focusVisible = presence.focusedSpaceUid === undefined ||
        visibleSpaceUids.has(presence.focusedSpaceUid);
      return create(HumanPresenceSchema, {
        participantUid: presence.participantUid,
        clientUid: presence.clientUid,
        attention: presence.attention,
        reportedAt: timestamp(presence.reportedAt),
        ...(focusVisible && presence.focusedSpaceUid !== undefined
          ? { focusedSpaceUid: presence.focusedSpaceUid }
          : {}),
        ...(focusVisible && presence.focusedThreadUid !== undefined
          ? { focusedThreadUid: presence.focusedThreadUid }
          : {}),
      });
    }).sort((left, right) =>
      left.attention - right.attention ||
      compareTimestampDescending(left.reportedAt, right.reportedAt) ||
      compareUtf8(left.participantUid, right.participantUid) ||
      compareUtf8(left.clientUid, right.clientUid)
    );
    const humans = visiblePresences.slice(0, limits.humans);
    const omittedHumanCount = visiblePresences.length - humans.length;
    const omittedAgentCount =
      orderedParticipantUids.length - agents.length;
    const omittedAgentActivityCount =
      allAgentActivities.length - projectedAgentActivities.length;
    const omittedThreadCount = threadRows.length - projectedThreads.length;
    const omittedReadCursorCount = allProjectedCursors.length - readCursors.length;
    const observedSessions = readObservedSessions(ctx.configuration.observationReader, {
      principalUid: ctx.session!.principal.principalUid,
      visibleSpaceUids,
      now: snapshotTimestamp,
      limit: limits.observedSessions,
      authorizeHostWideRead: () => ctx.configuration.authorization.authorize({
        principalUid: ctx.session!.principal.principalUid,
        participantUid: ctx.session!.participant.participantUid,
        capability: CORE_ATTENTION,
        level: GrantLevelValue.READ,
        scope: { hostWide: true },
      }).allowed,
    });
    const projection = create(AttentionProjectionSchema, {
      complete:
        omittedAgentCount === 0 &&
        omittedAgentActivityCount === 0 &&
        omittedHumanCount === 0 &&
        omittedThreadCount === 0 &&
        omittedReadCursorCount === 0 &&
        omittedRecentResultCount === 0 &&
        observedSessions.complete,
      omittedAgentCount: boundedUint32(omittedAgentCount),
      omittedAgentActivityCount:
        boundedUint32(omittedAgentActivityCount),
      omittedHumanCount: boundedUint32(omittedHumanCount),
      omittedThreadCount: boundedUint32(omittedThreadCount),
      omittedReadCursorCount: boundedUint32(omittedReadCursorCount),
      omittedRecentResultCount: boundedUint32(omittedRecentResultCount),
      omittedObservedSessionCount: boundedUint32(
        observedSessions.omittedObservedSessionCount),
    });
    return create(EventEnvelopeSchema, {
      stream: create(StreamRefSchema, {
        kind: StreamKind.ATTENTION,
        scopeUid: ctx.hello.hostUid,
      }),
      seq: sequence,
      emittedAt: timestamp(now),
      event: {
        case: "attention",
        value: create(AttentionSnapshotSchema, {
          agents,
          humans,
          pendingAsks,
          readCursors,
          threads: projectedThreads.map(({ row }) => row),
          recentResults,
          observedSessions: observedSessions.rows,
          projection,
        }),
      },
    });
  }

export function hcxAttentionLimits(
  ctx: hcxCtx,

): {
    agents: number;
    agentActivities: number;
    humans: number;
    threads: number;
    readCursors: number;
    recentResults: number;
    observedSessions: number;
  } {
    const capability = ctx.session!.capabilities.get(
      capabilityKey(CORE_ATTENTION, CORE_ATTENTION_VERSION))!;
    return {
      agents: Number(capability.limits.max_attention_agents),
      agentActivities: Number(
        capability.limits.max_attention_agent_activities),
      humans: Number(capability.limits.max_attention_humans),
      threads: Number(capability.limits.max_attention_threads),
      readCursors: Number(capability.limits.max_attention_read_cursors),
      recentResults: Number(capability.limits.max_attention_recent_results),
      observedSessions: Number(capability.limits.max_attention_observed_sessions ?? 64n),
    };
  }

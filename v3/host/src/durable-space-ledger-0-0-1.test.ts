import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  AnnotationChangedSchema,
  AnnotationKind,
  AnnotationSchema,
  AnswerCommitMode,
  AskAnswerSchema,
  AskRaisedEventSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  TextPartSchema,
  TurnCompletedSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  admitAgent,
  createFoundation,
  databasePath,
  dispatchCreated,
  ledger,
  open,
  partAdded,
  partDelta,
  sequenceBytes,
  timestamp,
  turn,
  turnStarted,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("projects rich Turn, Annotation, Ask, and terminal state from one ordered ledger", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      const annotation = create(AnnotationSchema, {
        turnUid: "turn_agent",
        kind: AnnotationKind.PIN,
        participantUid: "prt_owner",
        createdAt: timestamp(7n),
      });
      const ask = create(AskSchema, {
        askUid: "ask_one",
        spaceUid: "spc_alpha",
        askingParticipantUid: "prt_agent",
        threadUid: "thr_main",
        state: AskState.PENDING,
        prompt: "Continue?",
        allowsFreeText: true,
        raisedSeq: 7n,
        createdAt: timestamp(8n),
      });
      repository.appendBatch("spc_alpha", [
        { event: dispatchCreated(), participantUid: "prt_owner" },
        { event: turnStarted() },
        { event: partAdded() },
        { event: partDelta() },
        {
          participantUid: "prt_owner",
          event: ledger({
            case: "annotationChanged",
            value: create(AnnotationChangedSchema, { annotation, active: true }),
          }),
        },
        {
          event: ledger({
            case: "askRaised",
            value: create(AskRaisedEventSchema, { ask }),
          }),
        },
        {
          participantUid: "prt_owner",
          event: ledger({
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: "ask_one",
              state: AskState.ANSWERED,
              resolution: {
                outcome: {
                  case: "answer",
                  value: create(AskAnswerSchema, {
                    text: "yes",
                    answeringParticipantUid: "prt_owner",
                    committedMode: AnswerCommitMode.FORK_RESUME,
                  }),
                },
                resolvedAt: timestamp(9n),
              },
            }),
          }),
        },
        {
          event: ledger({
            case: "turnCompleted",
            value: create(TurnCompletedSchema, {
              turnUid: "turn_agent",
              completedAt: timestamp(10n),
              durationMs: 25n,
              dispatchStatusChanged: create(DispatchStatusChangedSchema, {
                dispatchUid: "dsp_one",
                status: DispatchStatus.COMPLETED,
                targets: [
                  create(DispatchTargetSchema, {
                    participantUid: "prt_agent",
                    turnUid: "turn_agent",
                    turnStatus: TurnStatus.COMPLETED,
                  }),
                ],
                completedAt: timestamp(10n),
              }),
            }),
          }),
        },
      ]);

      const snapshot = repository.snapshot("spc_alpha");
      expect(snapshot.asOfSequence).toBe(9n);
      expect(snapshot.asks[0]?.raisedSeq).toBe(7n);
      expect(snapshot.dispatches).toHaveLength(1);
      expect(snapshot.annotations).toHaveLength(1);
      expect(snapshot.asks[0]?.state).toBe(AskState.ANSWERED);
      const target = snapshot.turns.find((value) => value.turnUid === "turn_agent");
      expect(target?.status).toBe(TurnStatus.COMPLETED);
      expect(target?.durationMs).toBe(25n);
      expect(target?.parts[0]?.part.case).toBe("text");
      if (target?.parts[0]?.part.case === "text") {
        expect(target.parts[0].part.value.text).toBe("hello world");
      }
    } finally {
      repository.close();
    }
  });

test("keeps PIN state shared per Turn while reactions remain participant-attributed", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      });
      const pin = (
        setterParticipantUid: string,
        actorParticipantUid: string,
        active: boolean,
        createdOffset = 7n,
      ) => ({
        participantUid: actorParticipantUid,
        event: ledger({
          case: "annotationChanged" as const,
          value: create(AnnotationChangedSchema, {
            annotation: create(AnnotationSchema, {
              turnUid: "turn_agent",
              kind: AnnotationKind.PIN,
              participantUid: setterParticipantUid,
              createdAt: timestamp(createdOffset),
            }),
            active,
          }),
        }),
      });
      repository.append("spc_alpha", pin("prt_owner", "prt_owner", true));
      const afterSet = repository.lastSequence("spc_alpha");
      expect(() => repository.append(
        "spc_alpha",
        pin("prt_agent", "prt_agent", true),
      )).toThrow("idempotent set");
      expect(repository.lastSequence("spc_alpha")).toBe(afterSet);
      expect(repository.snapshot("spc_alpha").annotations).toHaveLength(1);
      expect(repository.snapshot("spc_alpha").annotations[0]?.participantUid).toBe(
        "prt_owner",
      );
      expect(() => repository.append(
        "spc_alpha",
        pin("prt_owner", "prt_agent", false, 8n),
      )).toThrow("retained Annotation exactly");
      expect(repository.lastSequence("spc_alpha")).toBe(afterSet);
      repository.append(
        "spc_alpha",
        pin("prt_owner", "prt_agent", false),
      );
      expect(repository.snapshot("spc_alpha").annotations).toHaveLength(0);
    } finally {
      repository.close();
    }
  });

test("enforces immutable participant identity and active hosted-agent targets", () => {
    const repository = open();
    try {
      createFoundation(repository);
      expect(() => repository.admitParticipant("spc_alpha", create(ParticipantSchema, {
        participantUid: "prt_agent",
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Agent",
        createdAt: timestamp(2n),
      }))).toThrow("agent_uid");
      const deactivated = create(ParticipantSchema, {
        participantUid: "prt_agent",
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Agent",
        agentUid: "agt_one",
        principalUid: "prn_agent",
        createdAt: timestamp(2n),
        deactivatedAt: timestamp(3n),
      });
      repository.admitParticipant("spc_alpha", deactivated);
      expect(() => repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      })).toThrow("queued hosted-agent");
      const changed = clone(ParticipantSchema, deactivated);
      changed.displayName = "Rewritten";
      expect(() => repository.admitParticipant("spc_alpha", changed)).toThrow(
        "identity is immutable",
      );
      expect(repository.lastSequence("spc_alpha")).toBe(1n);
    } finally {
      repository.close();
    }
  });

test("accepts regenerated Dispatches only when they reuse the input Turn exactly", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      });
      const input = turn("turn_input", "prt_owner", TurnStatus.COMPLETED);
      const target = turn("turn_agent_two", "prt_agent", TurnStatus.QUEUED);
      target.dispatchUid = "dsp_two";
      const regenerated = ledger({
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, {
          dispatch: create(DispatchSchema, {
            dispatchUid: "dsp_two",
            spaceUid: "spc_alpha",
            threadUid: "thr_main",
            inputTurnUid: "turn_input",
            status: DispatchStatus.RUNNING,
            targets: [create(DispatchTargetSchema, {
              participantUid: "prt_agent",
              turnUid: "turn_agent_two",
              turnStatus: TurnStatus.QUEUED,
            })],
            createdAt: timestamp(5n),
          }),
          inputTurn: input,
          targetTurns: [target],
        }),
      });
      repository.append("spc_alpha", {
        event: regenerated,
        participantUid: "prt_owner",
      });
      expect(repository.snapshot("spc_alpha").turns.filter((value) =>
        value.turnUid === "turn_input"
      )).toHaveLength(1);
      const historical = repository.conversationAt(
        "spc_alpha",
        repository.lastSequence("spc_alpha"),
      );
      expect(historical.turns.map((value) => value.view.turn?.turnUid)).toEqual([
        "turn_input",
        "turn_agent",
        "turn_agent_two",
      ]);
      expect(historical.dispatches.map((value) => value.dispatch.dispatchUid)).toEqual([
        "dsp_one",
        "dsp_two",
      ]);

      const changedInput = clone(TurnSchema, input);
      changedInput.parts.push(create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "changed" }) },
      }));
      if (regenerated.event.case !== "dispatchCreated") throw new Error("bad fixture");
      regenerated.event.value.dispatch!.dispatchUid = "dsp_three";
      regenerated.event.value.inputTurn = changedInput;
      regenerated.event.value.targetTurns[0]!.turnUid = "turn_agent_three";
      regenerated.event.value.targetTurns[0]!.dispatchUid = "dsp_three";
      regenerated.event.value.dispatch!.targets[0]!.turnUid = "turn_agent_three";
      expect(() => repository.append("spc_alpha", {
        event: regenerated,
        participantUid: "prt_owner",
      })).toThrow(
        "reuse the immutable input Turn exactly",
      );
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });

test("stamps Ask raised_seq and permits exactly one matched terminal resolution", () => {
    const path = databasePath();
    const repository = open(path);
    try {
      createFoundation(repository);
      admitAgent(repository);
      const askRaised = ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_once",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Answer once?",
            allowsFreeText: true,
            raisedSeq: 999n,
            createdAt: timestamp(8n),
          }),
        }),
      });
      repository.append("spc_alpha", { event: askRaised });
      expect(repository.snapshot("spc_alpha").asks[0]?.raisedSeq).toBe(2n);
      expect(repository.conversationAt("spc_alpha", 2n).asks)
        .toEqual([expect.objectContaining({
          raisedSequence: 2n,
          ask: expect.objectContaining({
            askUid: "ask_once",
            state: AskState.PENDING,
            raisedSeq: 2n,
          }),
        })]);
      const resolved = ledger({
        case: "askResolved",
        value: create(AskResolvedEventSchema, {
          askUid: "ask_once",
          state: AskState.ANSWERED,
          resolution: {
            outcome: {
              case: "answer",
              value: create(AskAnswerSchema, {
                text: "yes",
                answeringParticipantUid: "prt_owner",
                committedMode: AnswerCommitMode.FORK_RESUME,
              }),
            },
            resolvedAt: timestamp(9n),
          },
        }),
      });
      repository.append("spc_alpha", {
        event: resolved,
        participantUid: "prt_owner",
      });
      expect(repository.conversationAt("spc_alpha", 2n).asks[0]?.ask.state)
        .toBe(AskState.PENDING);
      expect(repository.conversationAt("spc_alpha", 3n).asks[0]?.ask.state)
        .toBe(AskState.ANSWERED);
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: 2n,
        states: [AskState.PENDING],
        limit: 2,
      })).toEqual([
        expect.objectContaining({
          askUid: "ask_once",
          state: AskState.PENDING,
          raisedSeq: 2n,
        }),
      ]);
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: 3n,
        states: [AskState.ANSWERED],
        limit: 2,
      })).toEqual([
        expect.objectContaining({
          askUid: "ask_once",
          state: AskState.ANSWERED,
          raisedSeq: 2n,
        }),
      ]);
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: 3n,
        states: [AskState.ANSWERED],
        afterRaisedSequence: 2n,
        afterAskUid: "ask_once",
        limit: 2,
      })).toEqual([]);
      expect(() => repository.append("spc_alpha", {
        event: resolved,
        participantUid: "prt_owner",
      })).toThrow("one pending-to-terminal transition");
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
      repository.append("spc_alpha", {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid: "ask_later",
              spaceUid: "spc_alpha",
              askingParticipantUid: "prt_agent",
              threadUid: "thr_main",
              state: AskState.PENDING,
              prompt: "Second?",
              allowsFreeText: true,
              createdAt: timestamp(10n),
            }),
          }),
        }),
      });
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: 4n,
        states: [AskState.PENDING, AskState.ANSWERED],
        limit: 2,
      }).map((ask) => ask.askUid)).toEqual(["ask_once", "ask_later"]);
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: 4n,
        states: [AskState.ANSWERED, AskState.PENDING],
        afterRaisedSequence: 2n,
        afterAskUid: "ask_once",
        limit: 2,
      }).map((ask) => ask.askUid)).toEqual(["ask_later"]);
      const inspection = new Database(path, {
        readonly: true,
        strict: true,
      });
      const plan = inspection.query(
        `EXPLAIN QUERY PLAN
         SELECT ask_uid, raised_seq, state, valid_from_seq, message
         FROM ask_versions
         WHERE space_uid = ? AND state = ?
           AND valid_from_seq <= ?
           AND (raised_seq, ask_uid) > (?, ?)
         ORDER BY raised_seq, ask_uid COLLATE BINARY
         LIMIT ?`,
      ).all(
        "spc_alpha",
        AskState.PENDING,
        sequenceBytes(4n),
        sequenceBytes(2n),
        "ask_once",
        2,
      ) as Array<{ detail: string }>;
      inspection.close(false);
      expect(plan.map(({ detail }) => detail).join("\n"))
        .toContain("(raised_seq,ask_uid)>(?,?)");
    } finally {
      repository.close();
    }
  });
});

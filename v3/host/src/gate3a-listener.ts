import { create } from "@bufbuild/protobuf";
import { RaiseAskRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerCommitMode,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { serveSpacesWebSocket } from "./bun-websocket-server.ts";
import {
  createTransportTestFixture,
  CLI_PARITY_EXECUTOR_PARTICIPANT_UID,
  CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import { gate3aTestPrivateKey } from "../../shared/ts/gate3a-test-key.ts";
import {
  GATE3A_ECHO_PROFILE,
  GATE3A_SECOND_ECHO_PROFILE,
  installGate3AHostedAgent,
} from "./gate3a-hosted-echo.ts";
import { DurableUidAllocator } from "./durable-uid-allocator.ts";
import { Gate3AAskAnswerRegistry } from "./gate3a-ask-answer-registry.ts";

function argument(name: string): string {
  const index = Bun.argv.indexOf(name);
  const value = index < 0 ? undefined : Bun.argv[index + 1];
  if (value === undefined || value.length === 0) throw new Error(`missing ${name}`);
  return value;
}

const databasePath = argument("--database");
const port = Number(argument("--port"));
if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
  throw new Error("invalid --port");
}

const durableUidAllocator = new DurableUidAllocator(`${databasePath}.uid-state.sqlite3`);

// Created before the fixture: the Router needs one stable public AnswerAsk
// runtime at configuration time, while each hosted agent turn builds its own
// coordinator later and joins this registry while it executes.
const askAnswerRegistry = new Gate3AAskAnswerRegistry();
const fixture = createTransportTestFixture({
  askAnswerController: askAnswerRegistry,
  databasePath,
  principalPrivateKey: gate3aTestPrivateKey,
  enableIncompleteAskRuntime: true,
  enableCliParityRuntime: Bun.argv.includes("--enable-cli-parity"),
  uid: (prefix) => durableUidAllocator.mint(prefix),
});
askAnswerRegistry.bindRepository(fixture.repository, () => new Date());
// One flag installs the whole development hosted-agent roster, so the
// walkthrough never has to keep a second flag in sync with the first.
const hostedEchoes = Bun.argv.includes("--enable-hosted-echo")
  ? [GATE3A_ECHO_PROFILE, GATE3A_SECOND_ECHO_PROFILE].map((profile, index) =>
    installGate3AHostedAgent(fixture, profile, {
      raiseAsk: index === 0,
      askAnswerRegistry,
    }))
  : [];
const syntheticAsks = installSyntheticAskSeeder(
  Bun.argv.includes("--seed-synthetic-ask"),
  hostedEchoes.map((echo) => echo.participantUid),
);
const paritySeed = Bun.argv.includes("--enable-cli-parity")
  ? createCliParitySeed()
  : undefined;
const server = serveSpacesWebSocket({
  router: fixture.router,
  frameUid: () => `frm_${Bun.randomUUIDv7().replaceAll("-", "").toLowerCase()}`,
  port,
  reconciliationIntervalMilliseconds: 25,
});

process.stdout.write(`READY ${server.port}\n`);
if (syntheticAsks.seeded !== undefined) {
  process.stdout.write(
    `SEEDED ${syntheticAsks.seeded.spaceUid} ${syntheticAsks.seeded.askUid}\n`,
  );
}
if (paritySeed !== undefined) {
  process.stdout.write(
    `PARITY ${paritySeed.spaceUid} ${paritySeed.threadUid} ${paritySeed.agentParticipantUid} ${paritySeed.autonomySessionUid}\n`,
  );
}

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await server.stop(true);
  syntheticAsks.stop();
  hostedEchoes.forEach((echo) => echo.stop());
  fixture.cleanup();
  durableUidAllocator.close();
  process.exit(0);
}

process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());

interface SyntheticAskActor {
  readonly sessionUid: string;
  readonly principalUid: string;
  readonly participantUid: string;
}

interface SyntheticAskSeed {
  readonly actor: SyntheticAskActor;
  readonly spaceUid: string;
  readonly threadUid: string;
  readonly askUid?: string;
  readonly profile: "gate3a" | "cli";
}

/** Development-only synthetic Ask seeding shared by Gate 3A and CLI acceptance. */
function installSyntheticAskSeeder(
  seedCliAsk: boolean,
  hostedEchoParticipantUids: readonly string[] = [],
): {
  readonly seeded?: { readonly spaceUid: string; readonly askUid: string };
  readonly stop: () => void;
} {
  const raisedSpaces = new Set<string>();
  const stop = fixture.repository.observeCommits((commit) => {
    if (fixture.configuration.budgetControllerParticipantUid !== undefined) {
      fixture.repository.admitParticipant(commit.spaceUid, create(ParticipantSchema, {
        participantUid: fixture.configuration.budgetControllerParticipantUid,
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Budget Controller (Development Only)",
        agentUid: transportTestUid("agt", 7_100),
        principalUid: transportTestUid("pri", 7_100),
        createdAt: transportTestTimestamp(),
      }));
    }
    if (raisedSpaces.has(commit.spaceUid)) return;
    const trigger = fixture.repository.replay(commit.spaceUid, commit.lastSequence)[0];
    if (
      trigger?.event.case !== "ledger" ||
      trigger.event.value.event.case !== "dispatchCreated"
    ) return;
    // A Dispatch served by any hosted Echo is answered by that agent, so the
    // synthetic human asker must stay out of it entirely.
    if (trigger.event.value.event.value.dispatch?.targets.some(
      (target) => hostedEchoParticipantUids.includes(target.participantUid),
    )) return;
    const space = fixture.repository.findSpace(commit.spaceUid);
    if (space === undefined) return;
    raisedSpaces.add(commit.spaceUid);
    const actor = {
      sessionUid: transportTestUid("ses", 7_001),
      principalUid: transportTestUid("pri", 7_002),
      participantUid: transportTestUid("prt", 7_003),
    };
    fixture.repository.admitParticipant(commit.spaceUid, create(ParticipantSchema, {
      participantUid: actor.participantUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Gate 3A Synthetic Asker (Development Only)",
      principalUid: actor.principalUid,
      createdAt: transportTestTimestamp(),
    }));
    try {
      seedSyntheticAsk({
        actor,
        spaceUid: commit.spaceUid,
        threadUid: space.defaultThreadUid,
        profile: "gate3a",
      });
    } catch (error) {
      process.stderr.write(`development synthetic Ask failed: ${String(error)}\n`);
    }
  });
  return {
    ...(seedCliAsk ? { seeded: createCliSyntheticAskSeed() } : {}),
    stop,
  };
}

function createCliSyntheticAskSeed(): { spaceUid: string; askUid: string } {
  const spaceUid = transportTestUid("spc", 90);
  const threadUid = transportTestUid("thr", 90);
  const askUid = transportTestUid("ask", 90);
  const asker = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 90),
    kind: ParticipantKind.HUMAN,
    displayName: "Synthetic Ask Fixture",
    principalUid: transportTestUid("pri", 90),
    createdAt: transportTestTimestamp(),
  });
  const actor = {
    sessionUid: transportTestUid("ses", 90),
    principalUid: asker.principalUid!,
    participantUid: asker.participantUid,
  };
  fixture.repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "CLI Synthetic Ask",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: asker.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: asker.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    creator: asker,
    emittedAt: new Date("2026-07-14T18:00:00.000Z"),
  });
  fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 2),
    kind: ParticipantKind.HUMAN,
    displayName: "Transport Test Owner",
    principalUid: transportTestUid("pri", 1),
    createdAt: transportTestTimestamp(),
  }));
  seedSyntheticAsk({ actor, spaceUid, threadUid, askUid, profile: "cli" });
  return { spaceUid, askUid };
}

function seedSyntheticAsk(seed: SyntheticAskSeed): string {
  const controller = fixture.configuration.askMutationController;
  if (controller === undefined) throw new Error("development Ask controller is missing");
  const gate3a = seed.profile === "gate3a";
  const response = controller.raiseAsk(create(RaiseAskRequestSchema, {
    spaceUid: seed.spaceUid,
    threadUid: seed.threadUid,
    kind: gate3a ? AskKind.QUESTION : AskKind.CONFIRMATION,
    prompt: gate3a
      ? "Which recovery path should the synthetic agent use?"
      : "Approve the synthetic CLI proof?",
    ...(gate3a
      ? { body: "Development-only Gate 3A Ask used to prove app rendering and answering." }
      : {}),
    options: gate3a
      ? [
        create(AskOptionSchema, {
          optionKey: "cold_snapshot",
          label: "Cold snapshot",
          description: "Replace the subscription with a fresh H2 snapshot.",
        }),
        create(AskOptionSchema, {
          optionKey: "retry_resume",
          label: "Retry resume",
          description: "Retry from the current stream cursor.",
        }),
      ]
      : [create(AskOptionSchema, {
        optionKey: "approve",
        label: "Approve",
      })],
    allowsFreeText: true,
    ...(gate3a ? {} : { expiryBehavior: AskExpiryBehavior.FAIL }),
    commitMode: AnswerCommitMode.FORK_RESUME,
    idempotencyKey: gate3a
      ? `gate3a-synthetic-ask:${seed.spaceUid}`
      : "cli-synthetic-ask",
  }), seed.actor, () => seed.askUid ?? fixture.configuration.uid("ask"));
  if (response.ask === undefined) throw new Error("synthetic Ask response omitted Ask");
  return response.ask.askUid;
}

function createCliParitySeed(): {
  readonly spaceUid: string;
  readonly threadUid: string;
  readonly agentParticipantUid: string;
  readonly autonomySessionUid: string;
} {
  const spaceUid = transportTestUid("spc", 7_300);
  const threadUid = transportTestUid("thr", 7_300);
  const owner = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 2),
    kind: ParticipantKind.HUMAN,
    displayName: "Transport Test Owner",
    principalUid: transportTestUid("pri", 1),
    createdAt: transportTestTimestamp(),
  });
  fixture.repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "CLI Feature Parity",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    creator: owner,
    emittedAt: new Date("2026-07-14T18:00:00.000Z"),
  });
  const agentParticipantUid = transportTestUid("prt", 7_301);
  fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: agentParticipantUid,
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "CLI Budget Target",
    agentUid: transportTestUid("agt", 7_301),
    principalUid: transportTestUid("pri", 7_301),
    createdAt: transportTestTimestamp(),
  }));
  fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: CLI_PARITY_EXECUTOR_PARTICIPANT_UID,
    kind: ParticipantKind.HUMAN,
    displayName: "CLI Supervised Executor",
    principalUid: CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
    createdAt: transportTestTimestamp(),
  }));
  fixture.repository.createGrantIdempotent(
    create(CreateGrantRequestSchema, {
      capability: "profile.work/1",
      level: GrantLevel.EXECUTE,
      decision: GrantDecision.PROMPT,
      principalUid: CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
      participantUid: CLI_PARITY_EXECUTOR_PARTICIPANT_UID,
      scope: create(GrantScopeSchema, {
        scope: { case: "spaceUid", value: spaceUid },
      }),
      reason: "CLI supervised Work acceptance",
      idempotencyKey: transportTestUid("idem", 7_303),
    }),
    transportTestUid("grt", 7_303),
    {
      principalUid: owner.principalUid!,
      participantUid: owner.participantUid,
    },
    TRANSPORT_TEST_DATE,
  );
  return {
    spaceUid,
    threadUid,
    agentParticipantUid,
    autonomySessionUid: transportTestUid("aut", 7_302),
  };
}

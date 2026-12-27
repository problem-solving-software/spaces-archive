import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  CronScheduleSpecSchema,
  ScheduleSchema,
  ScheduleState,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptTrigger,
  WorkItemSchema,
  WorkItemState,
  WorkMode,
  WorkSkipReason,
} from "@spaceskit/protocol";
import { describe, expect, test } from "bun:test";

import {
  CLIUsageError,
  formatWorkItem,
  parseConversationCommand,
  readConnectionEnvironment,
  requiredCapabilities,
} from "./conversation-commands.ts";

describe("conversation CLI command contract", () => {
  test("renders schedule next-run and missed-run state from generated Work messages", () => {
    const item = create(WorkItemSchema, {
      workItemUid: "wrk_x",
      title: "Scheduled proof",
      state: WorkItemState.ACTIVE,
      mode: WorkMode.SUPERVISED,
      revisionCount: 3n,
      schedule: create(ScheduleSchema, {
        scheduleUid: "job_x",
        state: ScheduleState.ACTIVE,
        spec: create(CronScheduleSpecSchema, {
          expression: "0 9 * * 1-5",
          timeZoneRef: "Europe/Berlin",
          missedRunGraceMs: 300_000n,
        }),
        nextRunAt: create(TimestampSchema, { seconds: 1_784_966_400n }),
      }),
    });
    const withinGrace = create(WorkAttemptSchema, {
      workAttemptUid: "run_x",
      state: WorkAttemptState.SUCCEEDED,
      trigger: WorkAttemptTrigger.MISSED_WITHIN_GRACE,
    });
    expect(formatWorkItem(item, withinGrace)).toContain("next 2026-07-25T08:00:00Z");
    expect(formatWorkItem(item, withinGrace)).toContain("last succeeded/missed-within-grace");

    const beyondGrace = create(WorkAttemptSchema, {
      workAttemptUid: "run_y",
      state: WorkAttemptState.SKIPPED,
      trigger: WorkAttemptTrigger.SCHEDULED,
      skipReason: WorkSkipReason.MISSED_GRACE,
    });
    expect(formatWorkItem(item, beyondGrace)).toContain("last skipped/scheduled/missed-grace");
  });

  test("parses every public conversation command and global --json", () => {
    expect(parseConversationCommand(["spaces", "list"])).toEqual({
      case: "spacesList",
      json: false,
    });
    expect(parseConversationCommand(["--json", "spaces", "create", "--name", "Lab"])).toEqual({
      case: "spacesCreate",
      json: true,
      name: "Lab",
    });
    expect(parseConversationCommand([
      "send", "--space", "spc_x", "--thread", "thr_x", "--target", "prt_agent",
      "hello", "ordinary", "client",
    ])).toEqual({
      case: "send",
      json: false,
      spaceUid: "spc_x",
      targetParticipantUid: "prt_agent",
      threadUid: "thr_x",
      text: "hello ordinary client",
    });
    expect(parseConversationCommand([
      "tail", "--space", "spc_x", "--from-seq", "42", "--json",
    ])).toEqual({
      case: "tail",
      json: true,
      spaceUid: "spc_x",
      fromSeq: 42n,
    });
    expect(parseConversationCommand(["asks", "list", "--space", "spc_x"])).toEqual({
      case: "asksList",
      json: false,
      spaceUid: "spc_x",
    });
    expect(parseConversationCommand([
      "asks", "answer", "ask_x", "--option", "yes", "--text", "because",
    ])).toEqual({
      askUid: "ask_x",
      case: "asksAnswer",
      json: false,
      optionKey: "yes",
      text: "because",
    });
    expect(parseConversationCommand([
      "cursors", "set", "--space", "spc_x", "--thread", "thr_x", "--seen-seq", "42",
    ])).toEqual({
      case: "cursorsSet",
      json: false,
      seenSeq: 42n,
      spaceUid: "spc_x",
      threadUid: "thr_x",
    });
    expect(parseConversationCommand(["--json", "cursors", "list", "--space", "spc_x"]))
      .toEqual({ case: "cursorsList", json: true, spaceUid: "spc_x" });
    expect(parseConversationCommand([
      "budgets", "set", "--space", "spc_x", "--name", "Daily", "--window", "utc-day",
      "--cost-micros", "1000", "--currency", "EUR", "--warn", "80,95",
    ])).toEqual({
      case: "budgetsSet",
      json: false,
      name: "Daily",
      spaceUid: "spc_x",
      costMicros: 1000n,
      currencyRef: "EUR",
      warningThresholdPercents: [80, 95],
      window: "utc-day",
    });
    expect(parseConversationCommand([
      "budgets", "set", "--budget", "bgt_x", "--revision", "3", "--space", "spc_x",
      "--name", "Lifetime", "--window", "lifetime", "--cost-micros", "2500000",
      "--currency", "EUR",
    ])).toEqual({
      budgetUid: "bgt_x",
      case: "budgetsSet",
      costMicros: 2500000n,
      currencyRef: "EUR",
      expectedRevisionCount: 3,
      json: false,
      name: "Lifetime",
      spaceUid: "spc_x",
      warningThresholdPercents: [],
      window: "lifetime",
    });
    expect(parseConversationCommand(["budgets", "status", "--space", "spc_x", "--json"]))
      .toEqual({ case: "budgetsStatus", json: true, spaceUid: "spc_x" });
    expect(parseConversationCommand([
      "bridges", "create", "--space", "spc_x", "--name", "Events", "--autonomy", "aut_x",
      "--webhook", "https://example.test/hook", "--start-after-seq", "4",
    ])).toEqual({
      autonomySessionUid: "aut_x",
      case: "bridgesCreate",
      json: false,
      name: "Events",
      spaceUid: "spc_x",
      startAfterSeq: 4n,
      webhookUrl: "https://example.test/hook",
    });
    expect(parseConversationCommand(["bridges", "list", "--space", "spc_x"]))
      .toEqual({ case: "bridgesList", json: false, spaceUid: "spc_x" });
    expect(parseConversationCommand(["bridges", "delete", "brg_x", "--revision", "2"]))
      .toEqual({ bridgeUid: "brg_x", case: "bridgesDelete", expectedRevisionCount: 2n, json: false });
    expect(parseConversationCommand([
      "bridges", "tail", "--space", "spc_x", "--bridge", "brg_x", "--from-seq", "2",
    ])).toEqual({
      bridgeUid: "brg_x",
      case: "bridgesTail",
      fromSeq: 2n,
      json: false,
      spaceUid: "spc_x",
    });
    expect(parseConversationCommand([
      "work", "create", "--space", "spc_x", "--thread", "thr_x", "--title", "Nightly check",
      "--target", "prt_agent", "--mode", "supervised", "--autonomy", "aut_x",
      "--schedule", "0 9 * * 1-5", "--time-zone", "Europe/Berlin",
      "--missed-run-grace-ms", "300000", "check", "the", "board",
    ])).toEqual({
      autonomySessionUid: "aut_x",
      case: "workCreate",
      json: false,
      missedRunGraceMs: 300000n,
      mode: "supervised",
      prompt: "check the board",
      scheduleExpression: "0 9 * * 1-5",
      spaceUid: "spc_x",
      targetParticipantUids: ["prt_agent"],
      threadUid: "thr_x",
      timeZoneRef: "Europe/Berlin",
      title: "Nightly check",
    });
    expect(parseConversationCommand([
      "work", "create", "--space", "spc_x", "--thread", "thr_x", "--title", "Manual check",
      "--target", "prt_one", "--target", "prt_two", "--mode", "manual", "do", "it",
    ])).toEqual({
      case: "workCreate",
      json: false,
      mode: "manual",
      prompt: "do it",
      spaceUid: "spc_x",
      targetParticipantUids: ["prt_one", "prt_two"],
      threadUid: "thr_x",
      title: "Manual check",
    });
    expect(parseConversationCommand([
      "work", "list", "--space", "spc_x", "--status", "active,blocked,running", "--json",
    ])).toEqual({
      case: "workList",
      json: true,
      spaceUid: "spc_x",
      statuses: ["active", "blocked", "running"],
    });
    expect(parseConversationCommand(["work", "show", "wrk_x"]))
      .toEqual({ case: "workShow", json: false, workItemUid: "wrk_x" });
    expect(parseConversationCommand(["work", "start", "wrk_x", "--revision", "3"]))
      .toEqual({ case: "workStart", expectedRevisionCount: 3n, json: false, workItemUid: "wrk_x" });
    expect(parseConversationCommand(["work", "cancel", "wrk_x", "--revision", "4", "--json"]))
      .toEqual({ case: "workCancel", expectedRevisionCount: 4n, json: true, workItemUid: "wrk_x" });
    expect(parseConversationCommand(["annotations", "pin", "trn_x", "--clear"]))
      .toEqual({ active: false, case: "annotationsPin", json: false, turnUid: "trn_x" });
    expect(parseConversationCommand([
      "annotations", "react", "trn_x", "--reaction", "👍", "--json",
    ])).toEqual({
      active: true,
      case: "annotationsReact",
      json: true,
      reaction: "👍",
      turnUid: "trn_x",
    });
    expect(parseConversationCommand(["annotations", "resolve", "thr_x"]))
      .toEqual({ case: "annotationsResolve", json: false, resolved: true, threadUid: "thr_x" });
    expect(parseConversationCommand(["annotations", "resolve", "thr_x", "--reopen"]))
      .toEqual({ case: "annotationsResolve", json: false, resolved: false, threadUid: "thr_x" });
  });

  test("rejects zero resume sequence and missing required values", () => {
    expect(() => parseConversationCommand([
      "tail", "--space", "spc_x", "--from-seq", "0",
    ])).toThrow(CLIUsageError);
    expect(() => parseConversationCommand(["spaces", "create", "--name", " "])).toThrow(
      "--name must be non-empty",
    );
    expect(() => parseConversationCommand(["send", "--space", "spc_x"])).toThrow(
      "send requires text",
    );
    expect(() => parseConversationCommand([
      "budgets", "set", "--space", "spc_x", "--name", "No cap", "--window", "lifetime",
    ])).toThrow("at least one of --tokens or --cost-micros");
    expect(() => parseConversationCommand([
      "bridges", "delete", "brg_x", "--revision", "0",
    ])).toThrow("--revision must be a positive integer");
    expect(() => parseConversationCommand([
      "annotations", "react", "trn_x", "--reaction", "",
    ])).toThrow("--reaction must be non-empty");
    expect(() => parseConversationCommand([
      "work", "create", "--space", "spc_x", "--thread", "thr_x", "--title", "Bad",
      "--target", "prt_x", "--mode", "manual", "--schedule", "* * * * *", "prompt",
    ])).toThrow("manual work cannot be scheduled");
    expect(() => parseConversationCommand([
      "work", "create", "--space", "spc_x", "--thread", "thr_x", "--title", "Bad",
      "--target", "prt_x", "--mode", "autonomous", "prompt",
    ])).toThrow("autonomous work requires --autonomy");
    expect(() => parseConversationCommand([
      "work", "list", "--space", "spc_x", "--status", "active,unknown",
    ])).toThrow("--status must contain only");
  });

  test("requires the Gate 3a env-injected URL and credential with a clear error", () => {
    expect(() => readConnectionEnvironment({})).toThrow(
      "SPACES_GATE3A_HOST_URL is required",
    );
    expect(() => readConnectionEnvironment({
      SPACES_GATE3A_HOST_URL: "ws://127.0.0.1:8787/",
    })).toThrow("SPACES_GATE3A_AUTH_SEED_HEX is required");
    expect(readConnectionEnvironment({
      SPACES_GATE3A_HOST_URL: "ws://127.0.0.1:8787/",
      SPACES_GATE3A_AUTH_SEED_HEX: "ab".repeat(32),
    })).toEqual({
      url: "ws://127.0.0.1:8787/",
      authSeedHex: "ab".repeat(32),
    });
  });

  test("maps every new command family to its advertised capability before RPC use", () => {
    expect(requiredCapabilities(parseConversationCommand([
      "cursors", "set", "--space", "spc_x", "--thread", "thr_x", "--seen-seq", "1",
    ]))).toEqual(["core.conversation"]);
    expect(requiredCapabilities(parseConversationCommand([
      "cursors", "list", "--space", "spc_x",
    ]))).toEqual(["core.attention"]);
    expect(requiredCapabilities(parseConversationCommand([
      "budgets", "status", "--space", "spc_x",
    ]))).toEqual(["core.budgets"]);
    expect(requiredCapabilities(parseConversationCommand([
      "bridges", "tail", "--space", "spc_x",
    ]))).toEqual(["profile.bridges", "profile.work"]);
    expect(requiredCapabilities(parseConversationCommand([
      "bridges", "list", "--space", "spc_x",
    ]))).toEqual(["profile.bridges"]);
    expect(requiredCapabilities(parseConversationCommand([
      "work", "list", "--space", "spc_x",
    ]))).toEqual(["profile.work"]);
    expect(requiredCapabilities(parseConversationCommand([
      "work", "start", "wrk_x", "--revision", "1",
    ]))).toEqual(["profile.work", "core.asks"]);
    expect(requiredCapabilities(parseConversationCommand([
      "annotations", "resolve", "thr_x",
    ]))).toEqual(["core.conversation"]);
  });
});

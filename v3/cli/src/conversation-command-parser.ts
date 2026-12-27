import {
  CLIUsageError,
  type BudgetWindowOption,
  type ConversationCommand,
  type WorkModeOption,
  type WorkStatusOption,
} from "./conversation-command-types.ts";

export function parseConversationCommand(args: readonly string[]): ConversationCommand {
  const mutable = [...args];
  const json = removeFlag(mutable, "--json");
  if (mutable[0] === "spaces" && mutable[1] === "list") {
    requireNoExtras(mutable.slice(2));
    return { case: "spacesList", json };
  }
  if (mutable[0] === "spaces" && mutable[1] === "create") {
    const tail = mutable.slice(2);
    const name = takeOption(tail, "--name");
    requireNoExtras(tail);
    if (name === undefined) throw new CLIUsageError("spaces create requires --name");
    if (name.trim() === "") throw new CLIUsageError("--name must be non-empty");
    return { case: "spacesCreate", json, name };
  }
  if (mutable[0] === "send") {
    const tail = mutable.slice(1);
    const spaceUid = takeOption(tail, "--space");
    const threadUid = takeOption(tail, "--thread");
    const targetParticipantUid = takeOption(tail, "--target");
    if (spaceUid === undefined) throw new CLIUsageError("send requires --space");
    if (tail.length === 0) throw new CLIUsageError("send requires text");
    if (tail.some((value) => value.startsWith("--"))) {
      throw new CLIUsageError(`unknown option ${tail.find((value) => value.startsWith("--"))}`);
    }
    const text = tail.join(" ");
    if (text.trim() === "") throw new CLIUsageError("send requires non-empty text");
    return {
      case: "send",
      json,
      spaceUid,
      ...(threadUid === undefined ? {} : { threadUid }),
      ...(targetParticipantUid === undefined ? {} : { targetParticipantUid }),
      text,
    };
  }
  if (mutable[0] === "tail") {
    const tail = mutable.slice(1);
    const spaceUid = takeOption(tail, "--space");
    const fromSeqText = takeOption(tail, "--from-seq");
    requireNoExtras(tail);
    if (spaceUid === undefined) throw new CLIUsageError("tail requires --space");
    let fromSeq: bigint | undefined;
    if (fromSeqText !== undefined) {
      if (!/^[1-9][0-9]*$/.test(fromSeqText)) {
        throw new CLIUsageError("--from-seq must be a positive integer");
      }
      fromSeq = BigInt(fromSeqText);
    }
    return { case: "tail", json, spaceUid, ...(fromSeq === undefined ? {} : { fromSeq }) };
  }
  if (mutable[0] === "asks" && mutable[1] === "list") {
    const tail = mutable.slice(2);
    const spaceUid = takeOption(tail, "--space");
    requireNoExtras(tail);
    if (spaceUid === undefined) throw new CLIUsageError("asks list requires --space");
    return { case: "asksList", json, spaceUid };
  }
  if (mutable[0] === "asks" && mutable[1] === "answer") {
    const askUid = mutable[2];
    if (askUid === undefined || askUid.startsWith("--")) {
      throw new CLIUsageError("asks answer requires <ask_uid>");
    }
    const tail = mutable.slice(3);
    const optionKey = takeOption(tail, "--option");
    const answerText = takeOption(tail, "--text");
    requireNoExtras(tail);
    if (optionKey === undefined) throw new CLIUsageError("asks answer requires --option");
    return {
      case: "asksAnswer",
      json,
      askUid,
      optionKey,
      ...(answerText === undefined ? {} : { text: answerText }),
    };
  }
  if (mutable[0] === "cursors" && mutable[1] === "set") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "cursors set");
    const threadUid = requiredOption(tail, "--thread", "cursors set");
    const seenSeq = unsignedInteger(requiredOption(tail, "--seen-seq", "cursors set"), "--seen-seq");
    requireNoExtras(tail);
    return { case: "cursorsSet", json, spaceUid, threadUid, seenSeq };
  }
  if (mutable[0] === "cursors" && mutable[1] === "list") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "cursors list");
    requireNoExtras(tail);
    return { case: "cursorsList", json, spaceUid };
  }
  if (mutable[0] === "budgets" && mutable[1] === "set") {
    const tail = mutable.slice(2);
    const budgetUid = takeOption(tail, "--budget");
    const revisionText = takeOption(tail, "--revision");
    const spaceUid = requiredOption(tail, "--space", "budgets set");
    const name = requiredOption(tail, "--name", "budgets set");
    const windowText = requiredOption(tail, "--window", "budgets set");
    const tokenText = takeOption(tail, "--tokens");
    const costText = takeOption(tail, "--cost-micros");
    const currencyRef = takeOption(tail, "--currency");
    const warningText = takeOption(tail, "--warn");
    requireNoExtras(tail);
    if (name.trim() === "") throw new CLIUsageError("--name must be non-empty");
    if (!["lifetime", "utc-day", "utc-week", "utc-month"].includes(windowText)) {
      throw new CLIUsageError("--window must be lifetime, utc-day, utc-week, or utc-month");
    }
    if (budgetUid === undefined && revisionText !== undefined) {
      throw new CLIUsageError("--revision requires --budget");
    }
    if (budgetUid !== undefined && revisionText === undefined) {
      throw new CLIUsageError("updating a budget requires --revision");
    }
    if (tokenText === undefined && costText === undefined) {
      throw new CLIUsageError("budgets set requires at least one of --tokens or --cost-micros");
    }
    if ((costText === undefined) !== (currencyRef === undefined)) {
      throw new CLIUsageError("--cost-micros and --currency must be supplied together");
    }
    if (warningText !== undefined && costText === undefined) {
      throw new CLIUsageError("--warn requires --cost-micros");
    }
    if (currencyRef !== undefined && !/^[A-Z]{3}$/.test(currencyRef)) {
      throw new CLIUsageError("--currency must be an uppercase ISO-4217 code");
    }
    return {
      case: "budgetsSet",
      json,
      ...(budgetUid === undefined ? {} : { budgetUid }),
      ...(revisionText === undefined ? {} : { expectedRevisionCount: positiveSafeInteger(revisionText, "--revision") }),
      spaceUid,
      name,
      window: windowText as BudgetWindowOption,
      ...(tokenText === undefined ? {} : { tokenCount: positiveUnsignedInteger(tokenText, "--tokens") }),
      ...(costText === undefined ? {} : { costMicros: positiveSignedInteger(costText, "--cost-micros") }),
      ...(currencyRef === undefined ? {} : { currencyRef }),
      warningThresholdPercents: parseWarningThresholds(warningText),
    };
  }
  if (mutable[0] === "budgets" && mutable[1] === "status") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "budgets status");
    requireNoExtras(tail);
    return { case: "budgetsStatus", json, spaceUid };
  }
  if (mutable[0] === "bridges" && mutable[1] === "create") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "bridges create");
    const name = requiredOption(tail, "--name", "bridges create");
    const autonomySessionUid = requiredOption(tail, "--autonomy", "bridges create");
    const webhookUrl = takeOption(tail, "--webhook");
    const signingSecretRef = takeOption(tail, "--signing-secret-ref");
    const command = takeOption(tail, "--command");
    const workingDirectoryPath = takeOption(tail, "--cwd");
    const timeoutText = takeOption(tail, "--timeout-ms");
    const startText = takeOption(tail, "--start-after-seq");
    requireNoExtras(tail);
    if (name.trim() === "") throw new CLIUsageError("--name must be non-empty");
    if ((webhookUrl === undefined) === (command === undefined)) {
      throw new CLIUsageError("bridges create requires exactly one of --webhook or --command");
    }
    if (webhookUrl !== undefined && (workingDirectoryPath !== undefined || timeoutText !== undefined)) {
      throw new CLIUsageError("--cwd and --timeout-ms require --command");
    }
    if (command !== undefined && (workingDirectoryPath === undefined || timeoutText === undefined)) {
      throw new CLIUsageError("--command requires --cwd and --timeout-ms");
    }
    if (signingSecretRef !== undefined && webhookUrl === undefined) {
      throw new CLIUsageError("--signing-secret-ref requires --webhook");
    }
    return {
      case: "bridgesCreate",
      json,
      spaceUid,
      name,
      autonomySessionUid,
      ...(startText === undefined ? {} : { startAfterSeq: unsignedInteger(startText, "--start-after-seq") }),
      ...(webhookUrl === undefined ? {} : { webhookUrl }),
      ...(signingSecretRef === undefined ? {} : { signingSecretRef }),
      ...(command === undefined ? {} : { command }),
      ...(workingDirectoryPath === undefined ? {} : { workingDirectoryPath }),
      ...(timeoutText === undefined ? {} : { timeoutMs: positiveUnsignedInteger(timeoutText, "--timeout-ms") }),
    };
  }
  if (mutable[0] === "bridges" && mutable[1] === "list") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "bridges list");
    requireNoExtras(tail);
    return { case: "bridgesList", json, spaceUid };
  }
  if (mutable[0] === "bridges" && mutable[1] === "delete") {
    const bridgeUid = requiredPositional(mutable[2], "bridges delete requires <bridge_uid>");
    const tail = mutable.slice(3);
    const revision = requiredOption(tail, "--revision", "bridges delete");
    requireNoExtras(tail);
    return { case: "bridgesDelete", json, bridgeUid, expectedRevisionCount: positiveUint64(revision, "--revision") };
  }
  if (mutable[0] === "bridges" && mutable[1] === "tail") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "bridges tail");
    const bridgeUid = takeOption(tail, "--bridge");
    const fromText = takeOption(tail, "--from-seq");
    requireNoExtras(tail);
    return {
      case: "bridgesTail", json, spaceUid,
      ...(bridgeUid === undefined ? {} : { bridgeUid }),
      ...(fromText === undefined ? {} : { fromSeq: positiveUnsignedInteger(fromText, "--from-seq") }),
    };
  }
  if (mutable[0] === "work" && mutable[1] === "create") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "work create");
    const threadUid = requiredOption(tail, "--thread", "work create");
    const title = requiredOption(tail, "--title", "work create");
    const targetParticipantUids = takeOptions(tail, "--target");
    const modeText = requiredOption(tail, "--mode", "work create");
    const autonomySessionUid = takeOption(tail, "--autonomy");
    const scheduleExpression = takeOption(tail, "--schedule");
    const timeZoneRef = takeOption(tail, "--time-zone");
    const graceText = takeOption(tail, "--missed-run-grace-ms");
    if (title.trim() === "") throw new CLIUsageError("--title must be non-empty");
    if (targetParticipantUids.length === 0) {
      throw new CLIUsageError("work create requires at least one --target");
    }
    if (!["manual", "supervised", "autonomous"].includes(modeText)) {
      throw new CLIUsageError("--mode must be manual, supervised, or autonomous");
    }
    const mode = modeText as WorkModeOption;
    const scheduleCount = [scheduleExpression, timeZoneRef, graceText]
      .filter((value) => value !== undefined).length;
    if (mode === "manual" && scheduleCount > 0) {
      throw new CLIUsageError("manual work cannot be scheduled");
    }
    if (scheduleCount !== 0 && scheduleCount !== 3) {
      throw new CLIUsageError(
        "a schedule requires --schedule, --time-zone, and --missed-run-grace-ms together",
      );
    }
    if (mode === "autonomous" && autonomySessionUid === undefined) {
      throw new CLIUsageError("autonomous work requires --autonomy");
    }
    if (scheduleExpression !== undefined && autonomySessionUid === undefined) {
      throw new CLIUsageError("scheduled work requires --autonomy");
    }
    if (tail.length === 0) throw new CLIUsageError("work create requires a prompt");
    if (tail.some((value) => value.startsWith("--"))) {
      throw new CLIUsageError(`unknown option ${tail.find((value) => value.startsWith("--"))}`);
    }
    const prompt = tail.join(" ");
    if (prompt.trim() === "") throw new CLIUsageError("work create requires a non-empty prompt");
    return {
      case: "workCreate",
      json,
      spaceUid,
      threadUid,
      title,
      targetParticipantUids,
      mode,
      prompt,
      ...(autonomySessionUid === undefined ? {} : { autonomySessionUid }),
      ...(scheduleExpression === undefined ? {} : {
        scheduleExpression,
        timeZoneRef: timeZoneRef!,
        missedRunGraceMs: positiveUnsignedInteger(graceText!, "--missed-run-grace-ms"),
      }),
    };
  }
  if (mutable[0] === "work" && mutable[1] === "list") {
    const tail = mutable.slice(2);
    const spaceUid = requiredOption(tail, "--space", "work list");
    const statusText = takeOption(tail, "--status");
    requireNoExtras(tail);
    const statuses = parseWorkStatuses(statusText);
    return { case: "workList", json, spaceUid, statuses };
  }
  if (mutable[0] === "work" && mutable[1] === "show") {
    const workItemUid = requiredPositional(mutable[2], "work show requires <work_item_uid>");
    requireNoExtras(mutable.slice(3));
    return { case: "workShow", json, workItemUid };
  }
  if (mutable[0] === "work" && (mutable[1] === "start" || mutable[1] === "cancel")) {
    const operation = mutable[1];
    const workItemUid = requiredPositional(
      mutable[2],
      `work ${operation} requires <work_item_uid>`,
    );
    const tail = mutable.slice(3);
    const revision = requiredOption(tail, "--revision", `work ${operation}`);
    requireNoExtras(tail);
    return {
      case: operation === "start" ? "workStart" : "workCancel",
      json,
      workItemUid,
      expectedRevisionCount: positiveUint64(revision, "--revision"),
    };
  }
  if (mutable[0] === "annotations" && mutable[1] === "pin") {
    const turnUid = requiredPositional(mutable[2], "annotations pin requires <turn_uid>");
    const tail = mutable.slice(3);
    const active = !removeFlag(tail, "--clear");
    requireNoExtras(tail);
    return { case: "annotationsPin", json, turnUid, active };
  }
  if (mutable[0] === "annotations" && mutable[1] === "react") {
    const turnUid = requiredPositional(mutable[2], "annotations react requires <turn_uid>");
    const tail = mutable.slice(3);
    const reaction = requiredOption(tail, "--reaction", "annotations react");
    const active = !removeFlag(tail, "--clear");
    requireNoExtras(tail);
    if (reaction.trim() === "") throw new CLIUsageError("--reaction must be non-empty");
    return { case: "annotationsReact", json, turnUid, reaction, active };
  }
  if (mutable[0] === "annotations" && mutable[1] === "resolve") {
    const threadUid = requiredPositional(mutable[2], "annotations resolve requires <thread_uid>");
    const tail = mutable.slice(3);
    const resolved = !removeFlag(tail, "--reopen");
    requireNoExtras(tail);
    return { case: "annotationsResolve", json, threadUid, resolved };
  }
  throw new CLIUsageError(usage());
}


function parseWorkStatuses(value: string | undefined): WorkStatusOption[] {
  if (value === undefined) return [];
  const statuses = value.split(",");
  const allowed: readonly WorkStatusOption[] = [
    "active", "paused", "running", "blocked", "completed", "cancelled",
  ];
  if (
    statuses.length === 0 ||
    statuses.some((status) => !allowed.includes(status as WorkStatusOption))
  ) {
    throw new CLIUsageError(
      "--status must contain only active, paused, running, blocked, completed, or cancelled",
    );
  }
  return [...new Set(statuses as WorkStatusOption[])];
}

function takeOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (args.indexOf(name, index + 1) >= 0) throw new CLIUsageError(`${name} may appear only once`);
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new CLIUsageError(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}

function takeOptions(args: string[], name: string): string[] {
  const values: string[] = [];
  while (true) {
    const index = args.indexOf(name);
    if (index < 0) return values;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new CLIUsageError(`${name} requires a value`);
    }
    values.push(value);
    args.splice(index, 2);
  }
}

function removeFlag(args: string[], name: string): boolean {
  const matches = args.filter((value) => value === name).length;
  if (matches > 1) throw new CLIUsageError(`${name} may appear only once`);
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function requireNoExtras(args: readonly string[]): void {
  if (args.length > 0) throw new CLIUsageError(`unexpected argument ${args[0]}`);
}

function requiredOption(args: string[], name: string, command: string): string {
  const value = takeOption(args, name);
  if (value === undefined) throw new CLIUsageError(`${command} requires ${name}`);
  return value;
}

function requiredPositional(value: string | undefined, message: string): string {
  if (value === undefined || value.startsWith("--")) throw new CLIUsageError(message);
  return value;
}

function unsignedInteger(value: string, name: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new CLIUsageError(`${name} must be a non-negative integer`);
  }
  return BigInt(value);
}

function positiveUnsignedInteger(value: string, name: string): bigint {
  if (!/^[1-9][0-9]*$/.test(value)) throw new CLIUsageError(`${name} must be a positive integer`);
  return BigInt(value);
}

function positiveSignedInteger(value: string, name: string): bigint {
  const parsed = positiveUnsignedInteger(value, name);
  if (parsed > 9_223_372_036_854_775_807n) throw new CLIUsageError(`${name} exceeds int64`);
  return parsed;
}

function positiveUint64(value: string, name: string): bigint {
  if (!/^[1-9][0-9]*$/.test(value)) throw new CLIUsageError(`${name} must be a positive integer`);
  const parsed = BigInt(value);
  if (parsed > 0xffff_ffff_ffff_ffffn) throw new CLIUsageError(`${name} exceeds uint64`);
  return parsed;
}

function positiveSafeInteger(value: string, name: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new CLIUsageError(`${name} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 0xffff_ffff) {
    throw new CLIUsageError(`${name} exceeds uint32`);
  }
  return parsed;
}

function parseWarningThresholds(value: string | undefined): number[] {
  if (value === undefined || value === "") return [];
  const thresholds = value.split(",").map((part) => positiveSafeInteger(part, "--warn"));
  if (thresholds.some((threshold) => threshold >= 100)) {
    throw new CLIUsageError("--warn percentages must be between 1 and 99");
  }
  if (new Set(thresholds).size !== thresholds.length) {
    throw new CLIUsageError("--warn percentages must be distinct");
  }
  return thresholds.sort((left, right) => left - right);
}


export function usage(): string {
  return [
    "usage:",
    "  spaces [--json] spaces list",
    "  spaces [--json] spaces create --name <name>",
    "  spaces [--json] send --space <uid> [--thread <uid>] [--target <participant_uid>] <text>",
    "  spaces [--json] tail --space <uid> [--from-seq <seq>]",
    "  spaces [--json] asks list --space <uid>",
    "  spaces [--json] asks answer <ask_uid> --option <key> [--text <text>]",
    "  spaces [--json] cursors set --space <uid> --thread <uid> --seen-seq <seq>",
    "  spaces [--json] cursors list --space <uid>",
    "  spaces [--json] budgets set [--budget <uid> --revision <n>] --space <uid> --name <name> --window <kind> [--tokens <n>] [--cost-micros <n> --currency <ISO>] [--warn <p,...>]",
    "  spaces [--json] budgets status --space <uid>",
    "  spaces [--json] bridges create --space <uid> --name <name> --autonomy <uid> (--webhook <https-url> [--signing-secret-ref <ref>] | --command <source> --cwd <path> --timeout-ms <n>) [--start-after-seq <seq>]",
    "  spaces [--json] bridges list --space <uid>",
    "  spaces [--json] bridges delete <bridge_uid> --revision <n>",
    "  spaces [--json] bridges tail --space <uid> [--bridge <uid>] [--from-seq <seq>]",
    "  spaces [--json] work create --space <uid> --thread <uid> --title <title> --target <participant_uid> [--target <participant_uid> ...] --mode <manual|supervised|autonomous> [--autonomy <uid>] [--schedule <cron> --time-zone <iana> --missed-run-grace-ms <n>] <prompt>",
    "  spaces [--json] work list --space <uid> [--status <active,paused,running,blocked,completed,cancelled>]",
    "  spaces [--json] work show <work_item_uid>",
    "  spaces [--json] work start <work_item_uid> --revision <n>",
    "  spaces [--json] work cancel <work_item_uid> --revision <n>",
    "  spaces [--json] annotations pin <turn_uid> [--clear]",
    "  spaces [--json] annotations react <turn_uid> --reaction <emoji> [--clear]",
    "  spaces [--json] annotations resolve <thread_uid> [--reopen]",
  ].join("\n");
}

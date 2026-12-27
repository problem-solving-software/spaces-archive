import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_PARITY_EXECUTOR_AUTH_SEED_HEX } from "../../host/src/transport-test-fixture.ts";

const AUTH_SEED = "9d61b19deffd5a60ba844af492ec2cc4" +
  "4449c5697b326919703bac031cae7f60";

type Child = Bun.Subprocess<"ignore", "pipe", "pipe">;

async function main(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-cli-conversation-"));
  let host: Child | undefined;
  const tails = new Set<Child>();
  try {
    host = Bun.spawn([
      process.execPath,
      join(import.meta.dir, "../../host/src/gate3a-listener.ts"),
      "--database",
      join(directory, "host.sqlite3"),
      "--port",
      "0",
      "--seed-synthetic-ask",
      "--enable-cli-parity",
    ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const hostLines = new LineCollector(host, "Gate 3a Host");
    const ready = await hostLines.waitFor((line) => line.startsWith("READY "));
    const seeded = await hostLines.waitFor((line) => line.startsWith("SEEDED "));
    const parity = await hostLines.waitFor((line) => line.startsWith("PARITY "));
    const port = requiredToken(ready, 1);
    const seededSpaceUid = requiredToken(seeded, 1);
    const askUid = requiredToken(seeded, 2);
    const paritySpaceUid = requiredToken(parity, 1);
    const parityThreadUid = requiredToken(parity, 2);
    const parityAgentParticipantUid = requiredToken(parity, 3);
    const parityAutonomySessionUid = requiredToken(parity, 4);
    const environment = {
      ...process.env,
      SPACES_GATE3A_HOST_URL: `ws://127.0.0.1:${port}/`,
      SPACES_GATE3A_AUTH_SEED_HEX: AUTH_SEED,
    };
    const workEnvironment = {
      ...environment,
      SPACES_GATE3A_AUTH_SEED_HEX: CLI_PARITY_EXECUTOR_AUTH_SEED_HEX,
    };

    const createdJson = await runCli(
      ["--json", "spaces", "create", "--name", "CLI Conversation Acceptance"],
      environment,
    );
    const created = JSON.parse(createdJson) as {
      space?: { spaceUid?: string; defaultThreadUid?: string };
    };
    const spaceUid = required(created.space?.spaceUid, "CreateSpace space_uid");
    const threadUid = required(created.space?.defaultThreadUid, "CreateSpace default_thread_uid");

    const listed = await runCli(["--json", "spaces", "list"], environment);
    if (!listed.includes(spaceUid) || !listed.includes(seededSpaceUid)) {
      throw new Error("spaces list omitted an active Space");
    }

    const firstText = "CLI replay proof";
    const firstDispatchJson = await runCli(
      ["--json", "send", "--space", spaceUid, firstText],
      environment,
    );
    const firstDispatch = dispatchIdentity(firstDispatchJson);

    const replayTail = spawnCli(
      ["--json", "tail", "--space", spaceUid, "--from-seq", "1"],
      environment,
    );
    tails.add(replayTail);
    const replayLines = new LineCollector(replayTail, "replay tail");
    await replayLines.waitFor((line) => line.includes(firstDispatch.dispatchUid));
    await stopTail(replayTail);
    tails.delete(replayTail);
    assertExactlyOnce(replayLines.lines, firstDispatch.dispatchUid, "replayed DispatchCreated");

    const liveTail = spawnCli(["--json", "tail", "--space", spaceUid], environment);
    tails.add(liveTail);
    const liveLines = new LineCollector(liveTail, "H2/live tail");
    await liveLines.waitFor((line) => line.includes(firstDispatch.inputTurnUid));
    assertExactlyOnce(liveLines.lines, firstDispatch.inputTurnUid, "H2 snapshot Turn");

    const secondText = "CLI live proof";
    const secondDispatchJson = await runCli([
      "--json",
      "send",
      "--space",
      spaceUid,
      "--thread",
      threadUid,
      secondText,
    ], environment);
    const secondDispatch = dispatchIdentity(secondDispatchJson);
    await liveLines.waitFor((line) => line.includes(secondDispatch.dispatchUid));
    await stopTail(liveTail);
    tails.delete(liveTail);
    assertExactlyOnce(liveLines.lines, secondDispatch.dispatchUid, "live DispatchCreated");
    assertExactlyOnce(liveLines.lines, firstDispatch.inputTurnUid, "snapshot/live de-duplication");

    const asks = await runCli(
      ["--json", "asks", "list", "--space", seededSpaceUid],
      environment,
    );
    if (!asks.includes(askUid)) throw new Error("asks list omitted the synthetic pending Ask");
    const answered = await runCli([
      "--json",
      "asks",
      "answer",
      askUid,
      "--option",
      "approve",
      "--text",
      "accepted by CLI proof",
    ], environment);
    if (!answered.includes(askUid) || !answered.includes("ASK_STATE_ANSWERED")) {
      throw new Error("asks answer did not return the final answered Ask");
    }
    const pendingAfterAnswer = await runCli(
      ["--json", "asks", "list", "--space", seededSpaceUid],
      environment,
    );
    if (pendingAfterAnswer.includes(askUid)) {
      throw new Error("answered Ask remained in the default pending listing");
    }

    const pinned = await runCli([
      "--json", "annotations", "pin", firstDispatch.inputTurnUid,
    ], environment);
    if (!pinned.includes("ANNOTATION_KIND_PIN")) throw new Error("annotations pin omitted the active PIN");
    const reacted = await runCli([
      "--json", "annotations", "react", firstDispatch.inputTurnUid, "--reaction", "👍",
    ], environment);
    if (!reacted.includes("👍")) throw new Error("annotations react omitted the active reaction");
    const resolved = await runCli([
      "--json", "annotations", "resolve", threadUid,
    ], environment);
    if (!resolved.includes("THREAD_STATUS_RESOLVED")) throw new Error("annotations resolve did not resolve the Thread");
    await runCli(["annotations", "resolve", threadUid, "--reopen"], environment);

    const cursor = await runCli([
      "--json", "cursors", "set", "--space", spaceUid, "--thread", threadUid,
      "--seen-seq", "1",
    ], environment);
    if (!cursor.includes(threadUid) || !cursor.includes('"seenSeq":"1"')) {
      throw new Error("cursors set did not return the effective generated cursor");
    }
    const attentionCursors = await runCli([
      "--json", "cursors", "list", "--space", spaceUid,
    ], environment);
    if (!attentionCursors.includes(threadUid) || !attentionCursors.includes('"seenSeq":"1"')) {
      throw new Error("cursors list did not read the cursor from AttentionSnapshot");
    }

    const budgetJson = await runCli([
      "--json", "budgets", "set", "--space", paritySpaceUid, "--name", "CLI threshold",
      "--window", "lifetime", "--cost-micros", "10", "--currency", "EUR", "--warn", "50",
    ], environment);
    const budgetUid = required(
      (JSON.parse(budgetJson) as { budget?: { budget?: { budgetUid?: string } } }).budget?.budget?.budgetUid,
      "Budget uid",
    );
    const budgetStatus = await runCli([
      "--json", "budgets", "status", "--space", paritySpaceUid,
    ], environment);
    if (!budgetStatus.includes(budgetUid) || !budgetStatus.includes('"warningThresholdPercents":[50]')) {
      throw new Error("budgets status omitted configured threshold/current-window state");
    }
    const blockedJson = await runCli([
      "--json", "send", "--space", paritySpaceUid, "--thread", parityThreadUid,
      "--target", parityAgentParticipantUid, "budget hit",
    ], environment);
    const blocked = JSON.parse(blockedJson) as {
      dispatch?: { askUid?: string; status?: string };
    };
    const budgetAskUid = required(blocked.dispatch?.askUid, "budget Ask uid");
    if (blocked.dispatch?.status !== "DISPATCH_STATUS_BLOCKED") {
      throw new Error("budget threshold dispatch was not BLOCKED");
    }
    const budgetAsks = await runCli([
      "--json", "asks", "list", "--space", paritySpaceUid,
    ], environment);
    if (!budgetAsks.includes(budgetAskUid) || !budgetAsks.includes("ASK_KIND_BUDGET")) {
      throw new Error("budget-hit Ask was not visible through asks list");
    }
    const deniedBudget = await runCli([
      "--json", "asks", "answer", budgetAskUid, "--option", "deny",
    ], environment);
    if (!deniedBudget.includes(budgetAskUid) || !deniedBudget.includes("ASK_STATE_ANSWERED")) {
      throw new Error("existing asks answer command did not resolve the budget-hit Ask");
    }

    const workJson = await runCli([
      "--json", "work", "create", "--space", paritySpaceUid, "--thread", parityThreadUid,
      "--title", "CLI supervised lifecycle", "--target", parityAgentParticipantUid,
      "--mode", "supervised", "prove", "the", "Work", "service",
    ], workEnvironment);
    const createdWork = JSON.parse(workJson) as {
      workItem?: { workItemUid?: string; revisionCount?: string; state?: string };
    };
    const workItemUid = required(createdWork.workItem?.workItemUid, "WorkItem uid");
    const initialWorkRevision = required(
      createdWork.workItem?.revisionCount,
      "WorkItem initial revision",
    );
    if (createdWork.workItem?.state !== "WORK_ITEM_STATE_ACTIVE") {
      throw new Error("work create did not return an ACTIVE WorkItem");
    }
    const activeWork = await runCli([
      "--json", "work", "list", "--space", paritySpaceUid, "--status", "active",
    ], workEnvironment);
    if (!activeWork.includes(workItemUid)) {
      throw new Error("work list active view omitted the created WorkItem");
    }
    const humanWork = await runCli([
      "work", "list", "--space", paritySpaceUid, "--status", "active",
    ], workEnvironment);
    if (!humanWork.includes(workItemUid) || !humanWork.includes("next none")) {
      throw new Error("human work list omitted schedule next-run state");
    }
    const shownWork = await runCli(["--json", "work", "show", workItemUid], workEnvironment);
    if (!shownWork.includes(workItemUid) || !shownWork.includes("WORK_MODE_SUPERVISED")) {
      throw new Error("work show omitted the generated supervised WorkItem");
    }

    const promptedStart = await runCliFailure([
      "work", "start", workItemUid, "--revision", initialWorkRevision,
    ], workEnvironment);
    if (!promptedStart.includes("Host error")) {
      throw new Error(`supervised work start did not surface its Grant prompt: ${promptedStart}`);
    }
    const workAsksJson = await runCli([
      "--json", "asks", "list", "--space", paritySpaceUid,
    ], workEnvironment);
    const workAsk = (JSON.parse(workAsksJson) as {
      asks?: Array<{
        askUid?: string;
        state?: string;
        approval?: { grant?: { context?: { capability?: string } } };
      }>;
    }).asks?.find((ask) =>
      ask.approval?.grant?.context?.capability === "profile.work/1" &&
      ask.state === "ASK_STATE_PENDING"
    );
    if (workAsk?.askUid === undefined) {
      throw new Error(
        `supervised Work Ask uid was absent; start=${promptedStart}; asks=${workAsksJson}`,
      );
    }
    const workAskUid = workAsk.askUid;
    const answeredWorkAsk = await runCli([
      "--json", "asks", "answer", workAskUid, "--option", "allow_once",
    ], environment);
    if (!answeredWorkAsk.includes(workAskUid) || !answeredWorkAsk.includes("ASK_STATE_ANSWERED")) {
      throw new Error("asks answer did not resolve the supervised Work checkpoint");
    }
    const executionPrompt = await runCliFailure([
      "work", "start", workItemUid, "--revision", initialWorkRevision,
    ], workEnvironment);
    if (!executionPrompt.includes("Host error")) {
      throw new Error(`supervised execution retry did not surface its checkpoint: ${executionPrompt}`);
    }
    const executionAsksJson = await runCli([
      "--json", "asks", "list", "--space", paritySpaceUid,
    ], workEnvironment);
    const executionAsk = (JSON.parse(executionAsksJson) as {
      asks?: Array<{
        askUid?: string;
        state?: string;
        approval?: { grant?: { context?: { capability?: string } } };
      }>;
    }).asks?.find((ask) =>
      ask.askUid !== workAskUid &&
      ask.approval?.grant?.context?.capability === "profile.work/1" &&
      ask.state === "ASK_STATE_PENDING"
    );
    const executionAskUid = required(
      executionAsk?.askUid,
      "supervised Work execution Ask uid",
    );
    await runCli([
      "--json", "asks", "answer", executionAskUid, "--option", "allow_once",
    ], environment);
    const startedWork = await runCli([
      "--json", "work", "start", workItemUid, "--revision", initialWorkRevision,
    ], workEnvironment);
    const workAttempt = (JSON.parse(startedWork) as {
      workAttempt?: { workAttemptUid?: string; dispatchUid?: string; state?: string };
    }).workAttempt;
    const workAttemptUid = required(workAttempt?.workAttemptUid, "WorkAttempt uid");
    const workDispatchUid = required(workAttempt?.dispatchUid, "Work Dispatch uid");
    let workBudgetAskUid: string | undefined;
    if (workAttempt?.state === "WORK_ATTEMPT_STATE_BLOCKED") {
      const pendingWorkBudgetAsks = await runCli([
        "--json", "asks", "list", "--space", paritySpaceUid,
      ], environment);
      const pendingWorkBudgetAsk = (JSON.parse(pendingWorkBudgetAsks) as {
        asks?: Array<{
          askUid?: string;
          kind?: string;
          state?: string;
          options?: Array<{ optionKey?: string }>;
        }>;
      }).asks?.find((ask) =>
        ask.kind === "ASK_KIND_BUDGET" && ask.state === "ASK_STATE_PENDING"
      );
      workBudgetAskUid = pendingWorkBudgetAsk?.askUid;
      if (workBudgetAskUid === undefined) {
        throw new Error("budget-blocked supervised Work omitted its existing Ask");
      }
      await runCli([
        "--json", "asks", "answer", workBudgetAskUid, "--option", "deny",
      ], environment);
    } else if (workAttempt?.state !== "WORK_ATTEMPT_STATE_DISPATCHED") {
      throw new Error(
        `answered supervised Work reached unsupported state ${workAttempt?.state ?? "absent"}`,
      );
    }
    const projectedWork = await runCli([
      "--json", "work", "list", "--space", paritySpaceUid,
      "--status", workBudgetAskUid === undefined ? "running" : "active",
    ], workEnvironment);
    if (!projectedWork.includes(workItemUid) || !projectedWork.includes(workAttemptUid)) {
      throw new Error("Work board view omitted its item/attempt pair");
    }
    if (
      workBudgetAskUid !== undefined &&
      !projectedWork.includes("WORK_ATTEMPT_STATE_FAILED")
    ) {
      throw new Error("budget denial did not project supervised Work to terminal FAILED");
    }

    const cancellableJson = await runCli([
      "--json", "work", "create", "--space", paritySpaceUid, "--thread", parityThreadUid,
      "--title", "CLI cancellation", "--target", parityAgentParticipantUid,
      "--mode", "manual", "cancel", "before", "dispatch",
    ], workEnvironment);
    const cancellable = (JSON.parse(cancellableJson) as {
      workItem?: { workItemUid?: string; revisionCount?: string };
    }).workItem;
    const cancelledWorkItemUid = required(cancellable?.workItemUid, "cancellable WorkItem uid");
    const cancelledWorkRevision = required(cancellable?.revisionCount, "cancellable WorkItem revision");
    const cancelledWork = await runCli([
      "--json", "work", "cancel", cancelledWorkItemUid, "--revision", cancelledWorkRevision,
    ], workEnvironment);
    if (!cancelledWork.includes(cancelledWorkItemUid) || !cancelledWork.includes("WORK_ITEM_STATE_CANCELLED")) {
      throw new Error("work cancel did not return terminal CANCELLED state");
    }

    const bridgeTail = spawnCli([
      "--json", "bridges", "tail", "--space", paritySpaceUid,
    ], environment);
    tails.add(bridgeTail);
    const bridgeLines = new LineCollector(bridgeTail, "Bridge lifecycle tail");
    const bridgeJson = await runCli([
      "--json", "bridges", "create", "--space", paritySpaceUid, "--name", "CLI delivery",
      "--autonomy", parityAutonomySessionUid, "--webhook", "https://example.test/events",
    ], environment);
    const createdBridge = JSON.parse(bridgeJson) as {
      bridge?: { bridgeUid?: string; revisionCount?: string };
    };
    const bridgeUid = required(createdBridge.bridge?.bridgeUid, "Bridge uid");
    await bridgeLines.waitFor((line) =>
      line.includes(bridgeUid) && line.includes("bridgeDeliveryStateChanged")
    );
    const bridgeList = await runCli([
      "--json", "bridges", "list", "--space", paritySpaceUid,
    ], environment);
    const listedBridge = (JSON.parse(bridgeList) as {
      bridges?: Array<{ bridgeUid?: string; revisionCount?: string }>;
    }).bridges?.find((bridge) => bridge.bridgeUid === bridgeUid);
    const bridgeRevision = required(listedBridge?.revisionCount, "Bridge revision");
    const deletedBridge = await runCli([
      "--json", "bridges", "delete", bridgeUid, "--revision", bridgeRevision,
    ], environment);
    if (!deletedBridge.includes(bridgeUid) || !deletedBridge.includes("BRIDGE_STATE_TOMBSTONED")) {
      throw new Error("bridges delete did not return the tombstoned Bridge");
    }
    await stopTail(bridgeTail);
    tails.delete(bridgeTail);

    process.stdout.write(`${JSON.stringify({
      status: "pass",
      check: "cli-conversation-real-host",
      spaceUid,
      replayDispatchUid: firstDispatch.dispatchUid,
      liveDispatchUid: secondDispatch.dispatchUid,
      answeredAskUid: askUid,
      budgetAskUid,
      budgetUid,
      bridgeUid,
      workItemUid,
      workAttemptUid,
      workDispatchUid,
      workAskUid,
      executionAskUid,
      ...(workBudgetAskUid === undefined ? {} : { workBudgetAskUid }),
      cancelledWorkItemUid,
      supervisedWorkCheckpoint: true,
      workTerminalObserved: true,
      cursorFromAttention: true,
      annotations: true,
      bridgeDeliveryObserved: true,
      exactDeduplication: true,
    })}\n`);
  } finally {
    for (const tail of tails) {
      tail.kill("SIGTERM");
      await tail.exited;
    }
    if (host !== undefined) {
      host.kill("SIGTERM");
      const exitCode = await host.exited;
      if (exitCode !== 0) {
        process.stderr.write(`Gate 3a Host exited with ${exitCode}\n`);
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

class LineCollector {
  readonly lines: string[] = [];
  readonly #child: Child;
  readonly #label: string;
  readonly #waiters: Array<{
    predicate: (line: string) => boolean;
    resolve: (line: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(child: Child, label: string) {
    this.#child = child;
    this.#label = label;
    void this.#pump();
  }

  waitFor(predicate: (line: string) => boolean): Promise<string> {
    const existing = this.lines.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#child.kill("SIGTERM");
        reject(new Error(`${this.#label} timed out waiting for output`));
      }, 10_000);
      this.#waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async #pump(): Promise<void> {
    const reader = this.#child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffered += decoder.decode(chunk.value, { stream: true });
        const parts = buffered.split("\n");
        buffered = parts.pop() ?? "";
        for (const line of parts) this.#accept(line);
      }
      buffered += decoder.decode();
      if (buffered !== "") this.#accept(buffered);
      const stderr = await new Response(this.#child.stderr).text();
      const error = new Error(
        `${this.#label} exited before expected output${stderr === "" ? "" : `: ${stderr.trim()}`}`,
      );
      for (const waiter of this.#waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const waiter of this.#waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(failure);
      }
    }
  }

  #accept(line: string): void {
    this.lines.push(line);
    for (let index = this.#waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.#waiters[index]!;
      if (!waiter.predicate(line)) continue;
      this.#waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(line);
    }
  }
}

function spawnCli(args: readonly string[], environment: Record<string, string | undefined>): Child {
  return Bun.spawn([
    process.execPath,
    join(import.meta.dir, "main.ts"),
    ...args,
  ], { env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

async function runCli(
  args: readonly string[],
  environment: Record<string, string | undefined>,
): Promise<string> {
  const child = spawnCli(args, environment);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`spaces ${args.join(" ")} failed (${exitCode}): ${stderr.trim()}`);
  }
  return stdout.trim();
}

async function runCliFailure(
  args: readonly string[],
  environment: Record<string, string | undefined>,
): Promise<string> {
  const child = spawnCli(args, environment);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode === 0) {
    throw new Error(`spaces ${args.join(" ")} unexpectedly succeeded: ${stdout.trim()}`);
  }
  return stderr.trim();
}

async function stopTail(child: Child): Promise<void> {
  child.kill("SIGTERM");
  await child.exited;
}

function dispatchIdentity(json: string): { dispatchUid: string; inputTurnUid: string } {
  const parsed = JSON.parse(json) as {
    dispatch?: { dispatchUid?: string; inputTurnUid?: string };
  };
  return {
    dispatchUid: required(parsed.dispatch?.dispatchUid, "dispatch_uid"),
    inputTurnUid: required(parsed.dispatch?.inputTurnUid, "input_turn_uid"),
  };
}

function assertExactlyOnce(lines: readonly string[], value: string, label: string): void {
  const count = lines.filter((line) => line.includes(value)).length;
  if (count !== 1) throw new Error(`${label} appeared ${count} times, expected exactly once`);
}

function required(value: string | undefined, label: string): string {
  if (value === undefined || value === "") throw new Error(`${label} was absent`);
  return value;
}

function requiredToken(line: string, index: number): string {
  return required(line.split(" ")[index], `token ${index} in ${line}`);
}

await main();

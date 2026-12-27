import {
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync } from "node:fs";
import {
  canonicalForeignSchemaSha256,
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  CodexAppServerError,
  discoverCodexAppServerThroughTransport,
  isolatedCodexEnvironment,
  realProcessControlAbsence,
  remainingUntil,
  runBoundedCommandForTest,
  probeCodexAppServer,
} from "./codex-app-server-adapter.ts";
import {
  CodexAppServerProtocolError,
  parseAppServerMessage,
} from "./codex-app-server-protocol.ts";
import {
  adapterModule,
  childReportedProcessGroup,
  descendantProcessCount,
  discover,
  discoveryFixture,
  fixture,
  fixtureProcessCount,
  probe,
  processAlive,
  temporaryHome,
  testProcessGroup,
} from "./codex-app-server-adapter-helpers.ts";

describe("restricted Codex app-server protocol adapter", () => {
test("pins the installed ChatGPT Codex compatibility tuple", () => {
    expect(CODEX_APP_SERVER_SUPPORTED_SCHEMA).toEqual({
      version: "codex-cli 0.153.4",
      schemaSha256: "e59f6d85b90aea65fc9ccae4cd0c477b6e02ac8afff9987c10667e69cd9a5aa7",
      v2SchemaSha256: "34e30a06f1be8f98dccfb6d47e08ef2237fb07a616f2140ccd86071227d6c403",
    });
  });

test("performs initialize/initialized and ignores an unknown notification", async () => {
    const result = await probe("normal");
    expect(result.userAgent).toBe("codex-fixture/1.0.0");
    expect(result.platformFamily).toBe("unix");
    expect(result.platformOs).toBe("macos");
    expect(result.ignoredNotificationCount).toBe(1);
    expect(result.deniedServerRequestCount).toBe(0);
    expect(result.forcedTermination).toBe(false);
    expect(processAlive(result.pid)).toBe(false);
  });

test("denies a server-initiated request before completing the handshake", async () => {
    const result = await probe("server-request");
    expect(result.deniedServerRequestCount).toBe(1);
    expect(result.ignoredNotificationCount).toBe(1);
    expect(processAlive(result.pid)).toBe(false);
  });

test.each([
    ["duplicate-id", "HARNESS_PROTOCOL_DUPLICATE_KEY"],
    ["malformed", "HARNESS_PROTOCOL_MALFORMED"],
    ["wrong-id", "HARNESS_PROTOCOL_OUT_OF_ORDER"],
    ["missing-result", "HARNESS_VERSION_UNSUPPORTED"],
    ["error-response", "HARNESS_VERSION_UNSUPPORTED"],
    ["invalid-emitted-at", "HARNESS_PROTOCOL_MALFORMED"],
  ])("rejects %s fixture output", async (mode, code) => {
    await expect(probe(mode)).rejects.toMatchObject({ code });
  });

test("bounds stdout, stderr, and handshake time and reaps every child", async () => {
    await expect(probe("oversize", { maximumLineBytes: 1_024 }))
      .rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
    await expect(probe("stderr-flood", { maximumStderrBytes: 1_024 }))
      .rejects.toMatchObject({ code: "HARNESS_LOG_LIMIT_EXCEEDED" });
    await expect(probe("hang", { handshakeTimeoutMs: 25, shutdownGraceMs: 25 }))
      .rejects.toMatchObject({ code: "HARNESS_HANDSHAKE_TIMEOUT" });
    await expect(probe("term-resistant", { handshakeTimeoutMs: 25, shutdownGraceMs: 25 }))
      .rejects.toMatchObject({ code: "HARNESS_HANDSHAKE_TIMEOUT" });
    await expect(probe("post-handshake-flood", { maximumStdoutBytes: 1_024 }))
      .rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
    expect(await fixtureProcessCount()).toBe(0);
  });

test("passes an exact allow-listed environment and rejects credential variables", async () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "must-not-cross";
    try {
      const result = await probe("normal");
      expect(result.userAgent).toBe("codex-fixture/1.0.0");
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
    const home = await temporaryHome();
    await expect(probeCodexAppServer({
      executable: process.execPath,
      command: [process.execPath, fixture, "normal"],
      cwd: home,
      environment: {
        ...isolatedCodexEnvironment(home),
        OPENAI_API_KEY: "forbidden",
      },
    })).rejects.toBeInstanceOf(CodexAppServerError);
  });

test("canonical foreign-schema fingerprints ignore object order but preserve array order", () => {
    const first = new TextEncoder().encode('{"z":1,"a":{"b":2,"a":3},"rows":[1,2]}');
    const reordered = new TextEncoder().encode('{"rows":[1,2],"a":{"a":3,"b":2},"z":1}');
    const changedArray = new TextEncoder().encode('{"z":1,"a":{"b":2,"a":3},"rows":[2,1]}');
    expect(canonicalForeignSchemaSha256(first)).toBe(canonicalForeignSchemaSha256(reordered));
    expect(canonicalForeignSchemaSha256(first)).not.toBe(canonicalForeignSchemaSha256(changedArray));
  });

test("admits emittedAtMs only as safe notification metadata", () => {
    expect(parseAppServerMessage(
      '{"method":"future/optional","params":{},"emittedAtMs":1720000000000}',
      1_024,
    )).toEqual({
      kind: "notification",
      method: "future/optional",
      params: {},
      emittedAtMs: 1_720_000_000_000,
    });
    for (const line of [
      '{"id":1,"result":{},"emittedAtMs":1720000000000}',
      '{"id":"request","method":"future/request","emittedAtMs":1720000000000}',
      '{"method":"future/optional","emittedAtMs":9007199254740992}',
    ]) {
      expect(() => parseAppServerMessage(line, 1_024))
        .toThrow(CodexAppServerProtocolError);
    }
  });

test.each(["old-version", "bad-version"])(
    "rejects the exact unsupported %s output before schema generation",
    async (mode) => {
      await expect(discover(mode)).rejects.toMatchObject({
        code: "HARNESS_VERSION_UNSUPPORTED",
      });
    },
  );

test.each([
    "missing-initialize",
    "missing-thread-start",
    "missing-thread-resume",
    "missing-thread-read",
    "missing-turn-start",
    "missing-turn-interrupt",
    "missing-initialized",
    "unreachable-turn",
  ])(
    "requires top-level methods for %s schemas",
    async (mode) => {
      await expect(discover(mode)).rejects.toMatchObject({
        code: "HARNESS_CAPABILITY_MISSING",
      });
    },
  );

test("rejects a changed schema digest despite the complete required method set", async () => {
    await expect(discover("complete")).rejects.toMatchObject({
      code: "HARNESS_VERSION_UNSUPPORTED",
    });
  });

test("parses closed transport output without exposing command construction", async () => {
    const calls: string[] = [];
    await expect(discoverCodexAppServerThroughTransport({
      transport: {
        runVersion: async () => {
          calls.push("runVersion");
          return {
            stdout: new TextEncoder().encode(`${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version}\n`),
            stderr: new Uint8Array(),
            exitCode: 0,
          };
        },
        generateSchemas: async () => {
          calls.push("generateSchemas");
          return {
            stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0,
            schema: new TextEncoder().encode("{}\n"),
            v2Schema: new TextEncoder().encode("{}\n"),
            clientRequests: new TextEncoder().encode(JSON.stringify({ oneOf: [] })),
            clientNotifications: new TextEncoder().encode(JSON.stringify({ oneOf: [] })),
          };
        },
      },
    })).rejects.toMatchObject({ code: "HARNESS_CAPABILITY_MISSING" });
    expect(calls).toEqual(["runVersion", "generateSchemas"]);
  });

test("bounds and reaps version and schema discovery failures", async () => {
    await expect(discover("version-flood")).rejects.toMatchObject({
      code: "HARNESS_OUTPUT_LIMIT_EXCEEDED",
    });
    await expect(discover("schema-oversize", { maximumSchemaBytes: 1_024 }))
      .rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
    await expect(discover("duplicate-schema")).rejects.toMatchObject({
      code: "HARNESS_VERSION_UNSUPPORTED",
    });
    await expect(discover("version-hang", { commandTimeoutMs: 25, shutdownGraceMs: 25 }))
      .rejects.toBeInstanceOf(CodexAppServerError);
    await expect(discover("schema-hang", { commandTimeoutMs: 25, shutdownGraceMs: 25 }))
      .rejects.toBeInstanceOf(CodexAppServerError);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("spends one absolute bound across version and schema rather than one per command", async () => {
    // The version command burns most of the bound and succeeds; the schema
    // command then hangs. Under a per-command budget the schema half would be
    // granted the full bound again, so the total would approach twice the
    // bound. Under one absolute deadline the schema half inherits only what is
    // left, so the total stays within the single bound plus grace.
    const commandTimeoutMs = 600;
    const shutdownGraceMs = 50;
    const started = performance.now();
    await expect(discover("version-slow:400", { commandTimeoutMs, shutdownGraceMs }))
      .rejects.toBeInstanceOf(CodexAppServerError);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(commandTimeoutMs + 4 * shutdownGraceMs);
    expect(await fixtureProcessCount()).toBe(0);
    expect(await descendantProcessCount()).toBe(0);
  });

test("never grants the second command a fresh budget once the deadline has passed", async () => {
    // The version command alone consumes the entire bound. The schema command
    // must therefore be refused outright rather than started with new time.
    const started = performance.now();
    await expect(discover("version-slow:300", { commandTimeoutMs: 250, shutdownGraceMs: 50 }))
      .rejects.toBeInstanceOf(CodexAppServerError);
    expect(performance.now() - started).toBeLessThan(250 + 4 * 50);
    expect(await fixtureProcessCount()).toBe(0);
    expect(await descendantProcessCount()).toBe(0);
  });

test.each([
    ["a timed-out child", "version-hang-descendant"],
    ["a schema child that outlives the bound", "schema-hang-descendant"],
  ])("reaps the whole process group of %s, not just the direct child", async (_label, mode) => {
    await expect(discover(mode, { commandTimeoutMs: 100, shutdownGraceMs: 100 }))
      .rejects.toBeInstanceOf(CodexAppServerError);
    expect(await fixtureProcessCount()).toBe(0);
    expect(await descendantProcessCount()).toBe(0);
  });

test("proves the group is gone even when the child never exits after KILL", async () => {
    // A child that ignores KILL cannot be produced with a real process, so the
    // signalling seam models one: every signal is delivered successfully and
    // the group is reported alive forever. The old shape proved absence only
    // on the normal return path, so this case could reach the caller having
    // merely *sent* a KILL. It must now fail closed.
    const control = {
      kill: () => undefined,
      groupExists: () => true,
    };
    await expect(discover("complete", {
      commandTimeoutMs: 200,
      shutdownGraceMs: 25,
      processControl: control,
    })).rejects.toMatchObject({ code: "HARNESS_SHUTDOWN_TIMEOUT" });
  });

test("treats EPERM as a failure to reap, never as absence", async () => {
    // `process.kill(-pid, 0)` throwing EPERM means the group is alive and
    // unreachable — the exact opposite of ESRCH. A blanket `catch` read it as
    // "already gone" and returned a clean reap for a surviving group.
    const eperm = Object.assign(new Error("operation not permitted"), {
      code: "EPERM",
      errno: -1,
    });
    await expect(discover("complete", {
      commandTimeoutMs: 500,
      shutdownGraceMs: 25,
      processControl: {
        kill: () => undefined,
        groupExists: () => {
          throw eperm;
        },
      },
    })).rejects.toMatchObject({ code: "HARNESS_SHUTDOWN_TIMEOUT" });

    const esrch = Object.assign(new Error("no such process"), {
      code: "ESRCH",
      errno: -3,
    });
    // The real control translates ESRCH — and only ESRCH — into absence, so
    // that translation is asserted on the production object rather than on a
    // substitute that could simply assert itself. A group that never existed
    // is reported absent; a probe that fails any other way propagates.
    expect(realProcessControlAbsence(esrch)).toBe(false);
    expect(() => realProcessControlAbsence(eperm)).toThrow();

    // And with the group reported absent, the same command runs to completion
    // and fails only on the fixture's deliberately unpinned schema digest —
    // the point being that it got *past* cleanup. Any reading that failed to
    // recognise absence would have failed closed with HARNESS_SHUTDOWN_TIMEOUT
    // before the digest was ever compared.
    await expect(discover("complete", {
      commandTimeoutMs: 5_000,
      shutdownGraceMs: 25,
      processControl: {
        kill: () => undefined,
        groupExists: () => false,
      },
    })).rejects.toMatchObject({ code: "HARNESS_VERSION_UNSUPPORTED" });
  });

test("a fast success under a large bound leaves no timer holding the loop", async () => {
    // The losing arm of a `Promise.race` against `setTimeout` stays armed and
    // referenced unless it is explicitly cleared. Under a 30s bound a
    // millisecond-long command would then pin the event loop for the full 30s.
    //
    // Measured in a child process, because only a real exit proves no
    // referenced timer survived: under `bun test` this process stays alive
    // regardless, so the timer would be invisible here. The child never calls
    // `process.exit` — it returns 0 only by running out of work to do.
    const script = `
      import { discoverCodexAppServer, isolatedCodexEnvironment } from ${JSON.stringify(adapterModule)};
      const home = ${JSON.stringify(await temporaryHome())};
      // The fixture's schemas deliberately do not match the pinned digest, so
      // discovery rejects. That is irrelevant: both commands ran and completed
      // in milliseconds either way, and the assertion is about when this
      // process is *able* to exit afterwards.
      await discoverCodexAppServer({
        executable: process.execPath,
        commandPrefix: [process.execPath, ${JSON.stringify(discoveryFixture)}, "complete"],
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        commandTimeoutMs: 30_000,
        shutdownGraceMs: 30_000,
        maximumSchemaBytes: 16 * 1024,
      }).catch(() => undefined);
    `;
    const started = performance.now();
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const elapsed = performance.now() - started;
    expect({
      code: result.exitCode,
      stderr: new TextDecoder().decode(result.stderr),
    }).toEqual({ code: 0, stderr: "" });
    // A stale 30s timer blows straight past this; a cleared one exits as soon
    // as discovery returns.
    expect(elapsed).toBeLessThan(10_000);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("reports zero budget for a spent deadline rather than clamping to 1ms", () => {
    // This is the whole of the defect, isolated from the clock races that make
    // it unobservable end-to-end. `remainingUntil` used to floor at 1, so an
    // exhausted deadline was handed back as a *legal* bound; the caller then
    // spawned a child and only afterwards timed it out. Both shapes end in the
    // same discovery error, so only the returned budget distinguishes them.
    //
    // Zero is the contract `runBoundedCommand` depends on: it refuses any
    // command whose bound is below one millisecond, so a spent deadline must
    // report zero for that refusal to be reachable at all.
    const spent = performance.now() - 1_000;
    expect(remainingUntil(spent)).toBe(0);
    expect(remainingUntil(performance.now())).toBe(0);
    // An unspent deadline is still reported as real, positive budget.
    expect(remainingUntil(performance.now() + 5_000)).toBeGreaterThan(4_000);
  });

test("isolated mode is the default and leads its own process group", async () => {
    // The default must stay exactly what every existing caller already relies
    // on. Asserted from the child's own `getpgid(0)` rather than from the
    // spawn options, because `detached: true` is what the parent *asked* for,
    // not evidence of where the child landed.
    const home = await temporaryHome();
    const result = await runBoundedCommandForTest(
      [process.execPath, discoveryFixture, "version-report-pgid", "--version"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 5_000,
        shutdownGraceMs: 100,
        maximumStdoutBytes: 512,
        maximumStderrBytes: 512,
      },
    );
    expect(result.exitCode).toBe(0);
    const pgid = childReportedProcessGroup(result.stdout);
    expect(pgid).not.toBe(testProcessGroup());
    expect(pgid).toBeGreaterThan(0);
  });

test("shared mode places the child in the caller's own process group", async () => {
    // The whole point of shared mode: the child joins the group its parent
    // already belongs to, so an outer owner of that group — in production the
    // native probe holding a single deadline — can clear everything the
    // command left behind in one signal.
    const home = await temporaryHome();
    const result = await runBoundedCommandForTest(
      [process.execPath, discoveryFixture, "version-report-pgid", "--version"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 5_000,
        shutdownGraceMs: 100,
        maximumStdoutBytes: 512,
        maximumStderrBytes: 512,
        processGroup: "shared",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(childReportedProcessGroup(result.stdout)).toBe(testProcessGroup());
  });

test("shared mode does not signal a direct child whose exit was observed", async () => {
    const home = await temporaryHome();
    let killChildCalls = 0;
    const result = await runBoundedCommandForTest(
      [process.execPath, "-e", "process.exit(0)"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 5_000,
        shutdownGraceMs: 100,
        maximumStdoutBytes: 512,
        maximumStderrBytes: 512,
        processGroup: "shared",
        processControl: {
          kill: () => undefined,
          groupExists: () => true,
          killChild: () => {
            killChildCalls += 1;
          },
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(killChildCalls).toBe(0);
  });

test("shared mode signals the direct child by positive pid, never the group", async () => {
    // A negative pid in shared mode would signal the caller's *own* group —
    // in production, the native probe that is supervising this very command.
    // The signalling seam records exactly which pid each signal was aimed at,
    // so a regression to `-pid` is visible here rather than as a mysteriously
    // dead supervisor.
    const home = await temporaryHome();
    const signalled: number[] = [];
    const result = await runBoundedCommandForTest(
      [process.execPath, discoveryFixture, "version-hang", "--version"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 25,
        shutdownGraceMs: 25,
        maximumStdoutBytes: 512,
        maximumStderrBytes: 512,
        processGroup: "shared",
        processControl: {
          // `kill` is the group-wide method. Shared mode must never reach it,
          // so it records a negative sentinel: if the runner ever regresses to
          // group signalling, the positive-pid assertion below fails loudly
          // instead of the supervisor dying silently in production.
          kill: (pid) => {
            signalled.push(-pid);
          },
          groupExists: () => false,
          killChild: (pid, signal) => {
            signalled.push(pid);
            process.kill(pid, signal);
          },
        },
      },
    );
    // The first timeout signal reaps the direct child. Shared cleanup must
    // observe that exit and leave the caller's group-owned stragglers alone.
    expect(result.exitCode).toBe(128);
    expect(signalled.length).toBeGreaterThan(0);
    expect(signalled.every((pid) => pid > 0)).toBe(true);
    expect(await fixtureProcessCount()).toBe(0);
  });
test("shared mode leaves same-group stragglers to the outer group owner", async () => {
    const home = await temporaryHome();
    const marker = `spaces-codex-shared-straggler-${process.pid}-${Math.random()}`;
    const reportPath = `${home}/straggler-pid`;
    const resultPromise = runBoundedCommandForTest(
      ["/bin/sh", "-c",
        'printf starting > "$1"; /bin/sh -c "$2" & printf %s "$!" > "$1"; wait',
        "shared-straggler", reportPath, `exec -a ${marker} sleep 30`],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 100,
        shutdownGraceMs: 100,
        maximumStdoutBytes: 512,
        maximumStderrBytes: 512,
        processGroup: "shared",
      },
    );
    let stragglerPid: number | undefined;
    for (let attempt = 0; attempt < 100 && stragglerPid === undefined; attempt += 1) {
      if (await Bun.file(reportPath).exists()) {
        const candidate = Number(await Bun.file(reportPath).text());
        if (Number.isSafeInteger(candidate) && candidate > 0) stragglerPid = candidate;
      }
      if (stragglerPid === undefined) await Bun.sleep(2);
    }
    const result = await resultPromise;
    expect(result.exitCode).toBe(128);
    if (stragglerPid === undefined) throw new Error("shared-mode fixture did not publish its straggler pid within 200 ms");
    expect(processAlive(stragglerPid)).toBe(true);
    process.kill(stragglerPid, "SIGKILL");
    for (let attempt = 0; attempt < 100 && processAlive(stragglerPid); attempt += 1) {
      await Bun.sleep(10);
    }
    expect(processAlive(stragglerPid)).toBe(false);
  });

test("refuses to spawn a command whose deadline is already spent", async () => {
    // The refusal `remainingUntil` unlocks, asserted where it is deterministic:
    // a zero-length bound means no child may be created. The signalling seam
    // records every signal the lifecycle sends, and a command that was never
    // spawned can never be signalled — so an empty log is direct evidence that
    // nothing was started, not an inference from an error code.
    const signals: string[] = [];
    const home = await temporaryHome();
    await expect(runBoundedCommandForTest(
      [process.execPath, discoveryFixture, "complete", "--version"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 0,
        shutdownGraceMs: 25,
        maximumStdoutBytes: 512,
        maximumStderrBytes: 512,
        processControl: {
          kill: (_pid, signal) => {
            signals.push(signal);
          },
          groupExists: () => false,
        },
      },
    )).rejects.toMatchObject({ code: "HARNESS_SHUTDOWN_TIMEOUT" });
    expect(signals).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("accounts for stdout delivered after the direct child exits", async () => {
    // The fixture puts the bytes in the pipe synchronously, then exits. Node's
    // `exit` event can win the race with the stream's data delivery, so the
    // output limit is only authoritative after the centralized reap/drain.
    const home = await temporaryHome();
    await expect(runBoundedCommandForTest(
      [process.execPath, discoveryFixture, "version-late-flood", "--version"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 1_000,
        shutdownGraceMs: 100,
        maximumStdoutBytes: 128,
        maximumStderrBytes: 128,
        processControl: {
          kill: () => undefined,
          groupExists: () => false,
        },
      },
    )).rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
  });

test("accounts for inherited-pipe bytes emitted after direct-child exit", async () => {
    const home = await temporaryHome();
    await expect(runBoundedCommandForTest(
      [process.execPath, discoveryFixture, "version-late-descendant-flood", "--version"],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 1_000,
        shutdownGraceMs: 250,
        maximumStdoutBytes: 128,
        maximumStderrBytes: 128,
        // Keep the descendant alive long enough for the centralized drain to
        // observe its late output; the fixture exits the descendant itself.
        processControl: {
          kill: () => undefined,
          groupExists: () => false,
        },
      },
    )).rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
  });

test("prefers a drained output overflow over a timeout primary", async () => {
    const home = await temporaryHome();
    const overflowPath = `${home}/overflow-written`;
    let killCount = 0;
    let cleanupSignal: "SIGTERM" | "SIGKILL" | undefined;
    let overflowObserved = false;
    const failure = await runBoundedCommandForTest(
      ["/bin/sh", "-c",
        'printf "%04096d" 0; printf observed > "$1"; sleep 30',
        "overflow", overflowPath],
      {
        cwd: home,
        environment: isolatedCodexEnvironment(home),
        timeoutMs: 25,
        shutdownGraceMs: 25,
        maximumStdoutBytes: 128,
        maximumStderrBytes: 128,
        processControl: {
          kill: (_pid, signal) => {
            killCount += 1;
            if (killCount >= 3) cleanupSignal = signal;
          },
          groupExists: (pid) => {
            try {
              if (cleanupSignal !== undefined && existsSync(overflowPath)) {
                if (!overflowObserved) {
                  overflowObserved = true;
                  return true;
                }
                const signal = cleanupSignal;
                cleanupSignal = undefined;
                process.kill(-pid, signal);
              }
              process.kill(-pid, 0);
              return true;
            } catch (error) {
              if (error instanceof Error && "code" in error && error.code === "ESRCH") {
                return false;
              }
              throw error;
            }
          },
        },
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toSatisfy((error: unknown) =>
      error instanceof CodexAppServerError &&
      error.code === "HARNESS_OUTPUT_LIMIT_EXCEEDED" &&
      error.cause instanceof AggregateError &&
      [...error.cause.errors].some((cause) =>
        cause instanceof CodexAppServerError && cause.code === "HARNESS_SHUTDOWN_TIMEOUT"
      )
    );
    expect(killCount).toBeGreaterThanOrEqual(3);
    expect(overflowObserved).toBe(true);
  });

test("does not hang on inherited pipes when the direct child exits first", async () => {
    // The direct child exits promptly but leaves a descendant holding the
    // stdout/stderr write ends open. An implementation that drains the pipes
    // to EOF would block here for the descendant's full lifetime; a bounded
    // drain plus a group kill returns within the bound.
    const started = performance.now();
    await expect(discover("version-orphan-descendant", {
      commandTimeoutMs: 500,
      shutdownGraceMs: 100,
    })).rejects.toBeInstanceOf(CodexAppServerError);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(await fixtureProcessCount()).toBe(0);
    expect(await descendantProcessCount()).toBe(0);
  });
});

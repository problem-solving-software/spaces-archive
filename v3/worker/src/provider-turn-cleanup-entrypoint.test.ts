import { afterEach, describe, expect, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AgentProviderSessionPersistence,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  ProviderTurnCleanupCommandSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  decodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";

/**
 * The wrapper substitutes only the verified transport, so these tests still
 * exercise the real entrypoint's environment, framing, and encoding checks
 * without needing the native addon present.
 */
const wrapper = new URL(
  "../fixtures/provider-turn-cleanup-wrapper.ts",
  import.meta.url,
).pathname;
const fixture = new URL(
  "../fixtures/codex-provider-cleanup-fixture.ts",
  import.meta.url,
).pathname;
const repositoryRoot = new URL("../../", import.meta.url).pathname;
const stateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
/**
 * One marker per test process, carried by every temporary root this run creates.
 *
 * The wrapper launches the provider fixture through a shim it writes under `TMPDIR`, which is
 * that root, so the fixture's command line carries the marker. `fixtureProcessCount` records the
 * matching PIDs and then queries only that tracked set; sibling clones and the test runner cannot
 * perturb the result.
 */
const runMarker =
  `spaces-provider-cleanup-entrypoint.${process.pid}-${randomBytes(4).toString("hex")}`;
const temporaryRoots: string[] = [];
const trackedFixturePids = new Set<number>();

afterEach(async () => {
  expect(await fixtureProcessCount()).toBe(0);
  await Promise.all(temporaryRoots.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

describe("cleanup-only production entrypoint", () => {
  test("observes a known-live fixture marker in ps argv", async () => {
    const root = await mkdtemp(join(tmpdir(), `${runMarker}.guard.`));
    temporaryRoots.push(root);
    const executable = join(root, "codex-fixture");
    await writeFile(executable, `#!${process.execPath}\nawait new Promise(() => undefined);\n`, {
      mode: 0o700,
    });
    const child = Bun.spawn([executable], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      let observed = false;
      for (let attempt = 0; attempt < 100 && !observed; attempt += 1) {
        observed = await fixtureProcessCount() > 0;
        if (!observed) await Bun.sleep(10);
      }
      expect(observed).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });

  test.each([
    ["completed", AgentTurnProviderTerminalOutcome.COMPLETED],
    ["interrupted", AgentTurnProviderTerminalOutcome.CANCELLED],
    ["failed", AgentTurnProviderTerminalOutcome.FAILED],
  ] as const)("emits one canonical minimal %s record", async (mode, outcome) => {
    const result = await run(mode);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const frame = exactFrame(result.stdout);
    const request = fromBinary(RecordAgentTurnProviderTerminalRequestSchema, frame);
    expect(canonicalProtoBytes(RecordAgentTurnProviderTerminalRequestSchema, request))
      .toEqual(frame);
    expect(request).toMatchObject({
      predecessorExecutionLeaseUid: "exl_predecessor",
      outcome,
      sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
      idempotencyKey: "provider-cleanup-entrypoint",
    });
    expect(decodeCodexProviderTerminalEvidence(request.evidence)).toEqual({
      schema: "spaces.openai.codex-app-server/provider-terminal-evidence/v1",
      providerSessionRef: "codex-thread",
      providerTurnRef: "codex-turn",
      turnStatus: mode,
      completedAt: 1_720_000_000,
    });
    expect(new TextDecoder().decode(request.evidence))
      .not.toContain("must not enter evidence");
  });

  test.each([
    ["wrong-thread", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["wrong-turn", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["missing-turn", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["duplicate-turn", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["malformed", "HARNESS_PROTOCOL_MALFORMED"],
    ["eof", "HARNESS_UNAVAILABLE"],
  ])("fails closed without a result frame for %s", async (mode, code) => {
    const result = await run(mode);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe(`${code}\n`);
  });

  /**
   * Cleanup no longer probes `--version`, and these two modes record why that is correct rather
   * than a lost check.
   *
   * The probe used to run the credentialed binary a second time, through `Bun.spawn`, purely to
   * read a version string — an unverified launch of the exact image the verified path exists to
   * protect, moments before the addon launched it properly. A substitution landing between the
   * two would have been executed by the probe and never seen by the addon.
   *
   * The version is still enforced, just by the two authorities that can prove it: the Host
   * admitted a version in its operation-19 evidence, and the addon compares the *loaded* image
   * against the sealed identity. A version string parsed from a third process adds nothing
   * those two do not already establish.
   *
   * So a fixture that would have reported an unsupported version now reaches cleanup like any
   * other, and still fails closed on the protocol contract. The assertion that matters is
   * unchanged and is asserted below: no result frame, non-zero exit.
   */
  test.each([["old-version"], ["bad-version"]])(
    "fails closed for %s without a credentialed version probe",
    async (mode) => {
      const result = await run(mode);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.byteLength).toBe(0);
      // Fails closed on the protocol contract rather than on a pre-spawn probe.
      expect(result.stderr.trim().length).toBeGreaterThan(0);
      expect(result.stderr).not.toContain("HARNESS_VERSION_UNSUPPORTED");
    },
  );

  test("rejects a changed state ref before launching the provider", async () => {
    const result = await run("completed", {
      configuredStateRef: "spaces.provider-state.other.v1",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe("PROVIDER_CLEANUP_STATE_UNAVAILABLE\n");
  });

  test("rejects execution-generation authority in cleanup mode", async () => {
    const result = await run("completed", {
      additionalEnvironment: { SPACES_WORKER_GENERATION: "42" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe("PROVIDER_CLEANUP_EXECUTION_ENV_FORBIDDEN\n");
  });
});

async function run(
  mode: string,
  options: {
    readonly configuredStateRef?: string;
    readonly additionalEnvironment?: Readonly<Record<string, string>>;
  } = {},
): Promise<{
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}> {
  const root = await mkdtemp(join(tmpdir(), `${runMarker}.`));
  temporaryRoots.push(root);
  const executable = join(root, "codex-fixture");
  await writeFile(
    executable,
    `#!${process.execPath}\n` +
      `process.argv.splice(2, 0, ${JSON.stringify(mode)});\n` +
      `await import(${JSON.stringify(pathToFileURL(fixture).href)});\n`,
    { mode: 0o700 },
  );
  await chmod(executable, 0o700);
  const child = Bun.spawn(
    [process.execPath, wrapper, mode],
    {
      cwd: repositoryRoot,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        TMPDIR: root,
        SPACES_WORKER_INPUT_FD: "0",
        SPACES_WORKER_OUTPUT_FD: "1",
        SPACES_CODEX_PROVIDER_STATE_REF:
          options.configuredStateRef ?? stateRef,
        SPACES_CODEX_PROVIDER_HOME: root,
        SPACES_CODEX_IMAGE_CDHASH_HEX: "0".repeat(40),
        ...options.additionalEnvironment,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (child.pid === undefined) throw new Error("cleanup wrapper did not expose a pid");
  child.stdin.write(frame(canonicalProtoBytes(
    ProviderTurnCleanupCommandSchema,
    cleanupCommand(),
  )));
  child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer().then((value) => new Uint8Array(value)),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function cleanupCommand() {
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: stateRef,
  });
  return create(ProviderTurnCleanupCommandSchema, {
    predecessorExecutionLeaseUid: binding.establishingExecutionLeaseUid,
    binding,
    providerTurnBindingSha256: createHash("sha256")
      .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding)).digest(),
    harnessRef: "openai.codex-app-server",
    providerRef: "openai",
    idempotencyKey: "provider-cleanup-entrypoint",
  });
}

function frame(body: Uint8Array): Uint8Array {
  const framed = new Uint8Array(4 + body.byteLength);
  new DataView(framed.buffer).setUint32(0, body.byteLength, false);
  framed.set(body, 4);
  return framed;
}

function exactFrame(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 5) throw new Error("missing cleanup response frame");
  const length = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(0, false);
  if (length === 0 || bytes.byteLength !== length + 4) {
    throw new Error("cleanup response frame is not exact");
  }
  return bytes.subarray(4);
}

async function fixtureProcessCount(): Promise<number> {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "pid=,command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  const rows = new TextDecoder().decode(result.stdout).split("\n");
  for (const row of rows) {
    if (!row.includes(runMarker)) continue;
    const pid = Number(row.trim().split(/\s+/, 1)[0]);
    if (Number.isInteger(pid) && pid > 0) trackedFixturePids.add(pid);
  }
  return rows.filter((row) => {
    const pid = Number(row.trim().split(/\s+/, 1)[0]);
    return trackedFixturePids.has(pid) && row.includes(runMarker);
  }).length;
}

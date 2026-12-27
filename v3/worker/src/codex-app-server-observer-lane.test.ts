import { describe, expect, test } from "bun:test";
import { ReportedLaunchClassification, ObservationEvidenceKind } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { installedCodexObserverCommand, processArgumentVectorSha256 } from "../../shared/ts/installed-codex-profile.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";
import { fixtureThread, observerFixture } from "./fixtures/codex-app-server-observer-fixture.ts";
import type { ObservationSubmissionReceipt } from "./observation-submission-protocol.ts";
import {
  deliverCodexObservationReceipt,
  runCodexAppServerObserverLane,
  type CodexObserverLaneChild,
  type CodexObserverLaneObserver,
  type CodexObserverLaneObserverOptions,
} from "./codex-app-server-observer-lane.ts";

const sourceUid = "obr_018f4a2b7c3e7d90a1b2c3d4e5f60711";
const receipt = {
  sourceUid,
  providerRef: "codex",
  providerSessionRef: "thread-fixture",
  idempotencyKey: "fixture-key",
  evidenceKind: ObservationEvidenceKind.SESSION_STARTED,
  reportedLaunchClassification: ReportedLaunchClassification.UNKNOWN,
} as const;

function child(exit: Promise<number> = new Promise(() => {})): CodexObserverLaneChild {
  return { exited: exit, terminate() {}, async dispose() {} };
}

describe("Codex app-server observer lane", () => {
  test("sweeps the lane-2 fixture socket and submits under the existing source", async () => {
    const fixture = await observerFixture((message, send) => {
      if (message.method === "initialize") send({ id: message.id, result: { userAgent: "fixture", codexHome: "/fixture", platformFamily: "unix", platformOs: "macos" } });
      if (message.method === "thread/loaded/list") send({ id: message.id, result: { data: ["thread-a"] } });
      if (message.method === "thread/list") send({ id: message.id, result: { data: [fixtureThread()] } });
    });
    const controller = new AbortController();
    const submitted: ObservationSubmissionReceipt[] = [];
    try {
      await runCodexAppServerObserverLane({
        sourceUid, token: new Uint8Array(32), executablePath: "/bin/codex",
        providerHome: "/fixture/home", temporaryDirectory: fixture.directory,
        sealedIdentity: { cdhash: new Uint8Array(20), device: 1n, inode: 2n, size: 3n, modificationSeconds: 4n, modificationNanoseconds: 5n },
        signal: controller.signal, prepareSocket: async () => fixture.path,
        spawn: () => child(),
        submit: (_token, value) => { submitted.push(value); controller.abort(); return "committed"; },
      });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ sourceUid, providerRef: "codex", providerSessionRef: "thread-a" });
    } finally { await fixture.dispose(); }
  });

  test("pins the Spaces-owned Unix socket argv", () => {
    const command = installedCodexObserverCommand("/Applications/ChatGPT.app/Contents/Resources/codex", "/private/tmp/spaces/app-server.sock");
    expect(command)
      .toEqual(["/Applications/ChatGPT.app/Contents/Resources/codex", "app-server", "--listen", "unix:///private/tmp/spaces/app-server.sock"]);
    expect(Buffer.from(processArgumentVectorSha256(command)).toString("hex"))
      .toBe("35f45481e115a993f00ef3594346dbaf7827b98e0e3213704584c27a935826c5");
    expect(() => installedCodexObserverCommand("codex", "/tmp/socket")).toThrow();
    expect(() => installedCodexObserverCommand("/bin/codex", "relative.sock")).toThrow();
  });

  test("retries the exact receipt with bounded backoff", async () => {
    const calls: unknown[] = [];
    const delays: number[] = [];
    await deliverCodexObservationReceipt(new Uint8Array(32).fill(7), receipt, {
      submit: (_token, value) => { calls.push(value); return calls.length < 3 ? "unavailable" : "committed"; },
      sleep: async milliseconds => { delays.push(milliseconds); },
    });
    expect(calls).toEqual([receipt, receipt, receipt]);
    expect(delays).toEqual([100, 250]);
  });

  test("gives up loudly after refusal without minting a new key", async () => {
    const keys: string[] = [];
    await expect(deliverCodexObservationReceipt(new Uint8Array(32), receipt, {
      submit: (_token, value) => { keys.push(value.idempotencyKey); return "refused"; },
      sleep: async () => {},
    })).rejects.toMatchObject({ code: "CODEX_OBSERVATION_SUBMISSION_UNAVAILABLE" });
    expect(keys).toEqual(["fixture-key", "fixture-key", "fixture-key"]);
  });

  test("reconnects with a fresh sweep and closes cleanly on cancellation", async () => {
    const controller = new AbortController();
    const epochs: string[] = [];
    const stopped: number[] = [];
    let connections = 0;
    const createObserver = (options: CodexObserverLaneObserverOptions): CodexObserverLaneObserver => {
      const index = connections++;
      epochs.push(options.connectionEpoch);
      return {
        async start() {
          options.onReceipt({ ...receipt, idempotencyKey: `fixture-${index}` });
          if (index === 0) queueMicrotask(() => options.onState?.("disconnected", new WorkerRuntimeError("HARNESS_UNEXPECTED_EXIT")));
          else queueMicrotask(() => controller.abort());
        },
        stop() { stopped.push(index); },
      };
    };
    const submitted: string[] = [];
    let terminated = false;
    let disposed = false;
    await runCodexAppServerObserverLane({
      sourceUid, token: new Uint8Array(32), executablePath: "/bin/codex",
      providerHome: "/fixture/home", temporaryDirectory: "/fixture/tmp",
      sealedIdentity: { cdhash: new Uint8Array(20), device: 1n, inode: 2n, size: 3n, modificationSeconds: 4n, modificationNanoseconds: 5n },
      signal: controller.signal,
      prepareSocket: async () => "/fixture/tmp/observer/app-server.sock",
      spawn: () => ({ exited: new Promise(() => {}), terminate() { terminated = true; },
        async dispose() { disposed = true; } }),
      createObserver,
      submit: (_token, value) => { submitted.push(value.idempotencyKey); return "committed"; },
      sleep: async () => {},
    });
    expect(epochs).toHaveLength(2);
    expect(new Set(epochs).size).toBe(2);
    expect(submitted).toEqual(["fixture-0", "fixture-1"]);
    expect(stopped).toEqual([0, 1]);
    expect(terminated).toBe(true);
    expect(disposed).toBe(true);
  });

  test("fails closed when the owned child exits unexpectedly", async () => {
    let start: (() => void) | undefined;
    const exited = new Promise<number>(resolve => { start = () => resolve(9); });
    await expect(runCodexAppServerObserverLane({
      sourceUid, token: new Uint8Array(32), executablePath: "/bin/codex",
      providerHome: "/fixture/home", temporaryDirectory: "/fixture/tmp",
      sealedIdentity: { cdhash: new Uint8Array(20), device: 1n, inode: 2n, size: 3n, modificationSeconds: 4n, modificationNanoseconds: 5n },
      prepareSocket: async () => "/fixture/tmp/observer/app-server.sock",
      spawn: () => child(exited),
      createObserver: options => ({ async start() { start?.(); }, stop() { options.onState?.("disconnected"); } }),
      submit: () => "committed",
      sleep: async () => {},
    })).rejects.toMatchObject({ code: "HARNESS_UNEXPECTED_EXIT" });
  });
});

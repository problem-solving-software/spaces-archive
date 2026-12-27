import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodyReader } from "./native-host-bridge-body-codec.ts";
import { NativeHostBridgeOperation as Op } from "./native-host-bridge-protocol.ts";
import { NativeObservationRuntime } from "./native-observation-runtime.ts";
import { DurableObservationStore } from "./durable-observation-store.ts";
import { decodeObservationConfigurationNext, encodeObservationConfigurationNext, encodeObservationSources,
  type ObservationConfigurationCommand, type ObservationSourceSnapshot } from "./native-observation-configuration-protocol.ts";

function sources(reader: BodyReader): ObservationSourceSnapshot[] {
  const count = reader.uint8();
  const result = Array.from({ length: count }, () => ({ observationSourceUid: reader.text(36), providerRef: reader.text(256) }));
  reader.requireEnd(); return result;
}

test("native controller commits repeatable source changes and restores only durable enabled sources", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-config-runtime-"));
  const options = { runtimeDirectory: directory, ownerPrincipalUid: "pri_00000000000070008000000000000001", assertExclusiveHostOwnership: () => {} };
  let runtime = new NativeObservationRuntime(options);
  const commands: ObservationConfigurationCommand[] = [
    ...[1, 1, 2, 2, 1].map(action => ({ action, providerRef: "claude" })),
    ...[0, 1, 1, 0, 2, 2, 0, 1].map(action => ({ action, providerRef: "codex" })),
    ...[0, 1, 2].map(action => ({ action, providerRef: "unsupported" })),
  ].map((command, index) => ({ ...command, handle: BigInt(index + 1), action: command.action as 0 | 1 | 2 }));
  let index = 0;
  const replies: Array<{ status: number; sources: ObservationSourceSnapshot[] }> = [];
  let complete!: () => void, fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
  try {
    runtime.start({ controlRequest: async (operation, body) => {
      if (operation === Op.OBSERVATION_SOURCES_SYNCHRONIZE) { expect(sources(new BodyReader(body))).toEqual([]); return new Uint8Array(); }
      if (operation === Op.OBSERVATION_CONFIG_NEXT) return encodeObservationConfigurationNext(commands[index]);
      if (operation === Op.OBSERVATION_CONFIG_ACKNOWLEDGE) {
        const reader = new BodyReader(body);
        expect(reader.uint64()).toBe(commands[index]!.handle);
        replies.push({ status: reader.uint8(), sources: sources(reader) });
        if (++index === commands.length) complete();
        return new Uint8Array();
      }
      if (operation === Op.OBSERVATION_NEXT) return Uint8Array.of(0);
      throw new Error("unexpected bridge operation");
    } }, () => fail(new Error("configuration delivery failed")));
    await done;
    expect(replies[0]!.sources).toHaveLength(1);
    expect(replies[1]).toEqual(replies[0]);
    expect(replies[2]!.sources).toEqual([]); expect(replies[3]!.sources).toEqual([]);
    expect(replies[4]!.sources[0]!.observationSourceUid).not.toBe(replies[0]!.sources[0]!.observationSourceUid);
    expect(replies[5]).toEqual({ status: 0, sources: replies[4]!.sources });
    expect(replies[6]!.status).toBe(0);
    expect(replies[6]!.sources.map(source => source.providerRef).sort()).toEqual(["claude", "codex"]);
    expect(replies[7]).toEqual(replies[6]); expect(replies[8]).toEqual(replies[6]);
    for (const index of [9, 10, 11]) expect(replies[index]).toEqual(replies[4]);
    const codexSource = replies[12]!.sources.find(source => source.providerRef === "codex")!;
    expect(replies[12]!.status).toBe(0);
    expect(codexSource.observationSourceUid).not.toBe(replies[6]!.sources.find(source => source.providerRef === "codex")!.observationSourceUid);
    expect(replies[12]!.sources.find(source => source.providerRef === "claude")).toEqual(replies[4]!.sources[0]);
    for (const index of [13, 14, 15]) expect(replies[index]).toEqual({ status: 1, sources: replies[12]!.sources });
    runtime.close();
    runtime = new NativeObservationRuntime(options);
    let restore!: (value: ObservationSourceSnapshot[]) => void;
    const restored = new Promise<ObservationSourceSnapshot[]>(resolve => { restore = resolve; });
    runtime.start({ controlRequest: async (operation, body) => {
      if (operation === Op.OBSERVATION_SOURCES_SYNCHRONIZE) { restore(sources(new BodyReader(body))); return new Uint8Array(); }
      return Uint8Array.of(0);
    } }, () => {});
    expect(await restored).toEqual(replies[12]!.sources);
    expect(runtime.reader.authenticatedSourceUids().size).toBe(0);
  } finally { runtime.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("configuration codec rejects malformed commands and ambiguous source snapshots", () => {
  expect(() => decodeObservationConfigurationNext(Uint8Array.of(0, 1))).toThrow();
  expect(() => encodeObservationConfigurationNext({ handle: 0n, action: 1, providerRef: "claude" })).toThrow();
  expect(() => encodeObservationConfigurationNext({ handle: 1n, action: 3 as 1, providerRef: "claude" })).toThrow();
  expect(() => encodeObservationConfigurationNext({ handle: 1n, action: 1, providerRef: "\ud800" })).toThrow();
  const source = { observationSourceUid: "obr_00000000000070008000000000000001", providerRef: "claude" };
  expect(() => encodeObservationSources([source, source])).toThrow();
});

test("durable configuration refusal is acknowledged instead of stranding the command", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-config-refusal-"));
  const owner = "pri_00000000000070008000000000000001";
  let runtime: NativeObservationRuntime | undefined;
  try {
    let nextUid = 1;
    const seed = new DurableObservationStore({
      path: join(directory, "host-observations.sqlite3"), assertExclusiveHostOwnership: () => {},
      authorizeSourceMutation: () => true,
      uid: prefix => `${prefix}_000000000000700080000000000000${String(nextUid++).padStart(2, "0")}`,
    });
    for (let index = 0; index < 16; index += 1) seed.registerSource(owner, `provider-${index}`);
    seed.close();
    runtime = new NativeObservationRuntime({ runtimeDirectory: directory, ownerPrincipalUid: owner, assertExclusiveHostOwnership: () => {} });
    let acknowledged!: (status: number) => void;
    const done = new Promise<number>(resolve => { acknowledged = resolve; });
    runtime.start({ controlRequest: async (operation, body) => {
      if (operation === Op.OBSERVATION_SOURCES_SYNCHRONIZE) return new Uint8Array();
      if (operation === Op.OBSERVATION_CONFIG_NEXT) return encodeObservationConfigurationNext({ handle: 1n, action: 1, providerRef: "claude" });
      if (operation === Op.OBSERVATION_CONFIG_ACKNOWLEDGE) { const reader = new BodyReader(body); reader.uint64(); acknowledged(reader.uint8()); return new Uint8Array(); }
      if (operation === Op.OBSERVATION_NEXT) return Uint8Array.of(0);
      throw new Error("unexpected bridge operation");
    } }, () => { throw new Error("unexpected runtime failure"); });
    expect(await done).toBe(1);
  } finally { runtime?.close(); rmSync(directory, { recursive: true, force: true }); }
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableUidAllocator } from "./durable-uid-allocator.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function statePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-uid-"));
  directories.push(directory);
  return join(directory, "uid-state.sqlite3");
}

describe("DurableUidAllocator", () => {
  test("persists one monotonic high-water across restart and clock rollback", () => {
    const path = statePath();
    const first = new DurableUidAllocator(path, {
      nowMilliseconds: () => Date.UTC(2030, 0, 1),
      randomBytes: () => new Uint8Array(10).fill(0x11),
    });
    const beforeRestart = first.mint("dsp");
    first.close();

    const restarted = new DurableUidAllocator(path, {
      nowMilliseconds: () => Date.UTC(2020, 0, 1),
      randomBytes: () => new Uint8Array(10).fill(0x00),
    });
    const afterRestart = restarted.mint("spc");
    restarted.close();

    expect(afterRestart.slice(4) > beforeRestart.slice(4)).toBe(true);
    expect(afterRestart).toMatch(/^spc_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/);
  });

  test("shares monotonicity across prefixes within one millisecond", () => {
    const allocator = new DurableUidAllocator(statePath(), {
      nowMilliseconds: () => 1_700_000_000_000,
      randomBytes: () => new Uint8Array(10).fill(0xff),
    });
    const first = allocator.mint("thr");
    const second = allocator.mint("trn");
    allocator.close();

    expect(second.slice(4) > first.slice(4)).toBe(true);
  });

  test("serializes independent generator instances through one durable state", () => {
    const path = statePath();
    const first = new DurableUidAllocator(path, {
      nowMilliseconds: () => 2_000,
      randomBytes: () => new Uint8Array(10).fill(0x22),
    });
    const second = new DurableUidAllocator(path, {
      nowMilliseconds: () => 1_000,
      randomBytes: () => new Uint8Array(10).fill(0x00),
    });

    const firstUid = first.mint("spc");
    const secondUid = second.mint("thr");
    const thirdUid = first.mint("dsp");
    first.close();
    second.close();

    expect(secondUid.slice(4) > firstUid.slice(4)).toBe(true);
    expect(thirdUid.slice(4) > secondUid.slice(4)).toBe(true);
  });

  test("fails closed on malformed durable high-water state", () => {
    const path = statePath();
    const database = new Database(path);
    database.exec(`
      CREATE TABLE gate3a_uid_allocator_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        last_uuid TEXT NOT NULL
      ) STRICT;
      INSERT INTO gate3a_uid_allocator_state(singleton, last_uuid)
      VALUES (1, 'not-a-uuid');
    `);
    database.close();

    const allocator = new DurableUidAllocator(path);
    expect(() => allocator.mint("dsp")).toThrow("durable uid high-water is invalid");
    allocator.close();
  });
});

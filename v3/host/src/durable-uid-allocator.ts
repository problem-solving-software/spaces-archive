import { Database } from "bun:sqlite";
import { randomBytes as nodeRandomBytes } from "node:crypto";

const UUID_V7_PATTERN = /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;
const MAX_TIMESTAMP = (1n << 48n) - 1n;
const MAX_RANDOM_PAYLOAD = (1n << 74n) - 1n;

interface DurableUidAllocatorOptions {
  readonly nowMilliseconds?: () => number;
  readonly randomBytes?: () => Uint8Array;
}

interface UuidV7Parts {
  readonly timestamp: bigint;
  readonly randomPayload: bigint;
}

/**
 * Gate 3A's persistent-listener UUIDv7 generator. One SQLite high-water is
 * shared across every durable entity prefix and survives Host restarts, so a
 * backward wall clock cannot make a newly minted uid sort before an old one.
 */
export class DurableUidAllocator {
  readonly #database: Database;
  readonly #nowMilliseconds: () => number;
  readonly #randomBytes: () => Uint8Array;
  readonly #mintInsideTransaction: (prefix: string) => string;

  constructor(statePath: string, options: DurableUidAllocatorOptions = {}) {
    this.#database = new Database(statePath, { create: true });
    this.#database.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS gate3a_uid_allocator_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        last_uuid TEXT NOT NULL
      ) STRICT;
    `);
    this.#nowMilliseconds = options.nowMilliseconds ?? Date.now;
    this.#randomBytes = options.randomBytes ?? (() => nodeRandomBytes(10));
    this.#mintInsideTransaction = this.#database.transaction((prefix: string) => {
      const row = this.#database.query(
        "SELECT last_uuid FROM gate3a_uid_allocator_state WHERE singleton = 1",
      ).get() as { last_uuid: string } | null;
      const previous = row === null ? undefined : decodeUuidV7(row.last_uuid);
      const now = this.#currentTimestamp();
      let timestamp = now;
      let randomPayload: bigint;

      if (previous !== undefined && now <= previous.timestamp) {
        timestamp = previous.timestamp;
        if (previous.randomPayload === MAX_RANDOM_PAYLOAD) {
          if (timestamp === MAX_TIMESTAMP) {
            throw new Error("durable uid timestamp space is exhausted");
          }
          timestamp += 1n;
          randomPayload = this.#freshRandomPayload();
        } else {
          randomPayload = previous.randomPayload + 1n;
        }
      } else {
        randomPayload = this.#freshRandomPayload();
      }

      const compact = encodeUuidV7({ timestamp, randomPayload });
      this.#database.query(`
        INSERT INTO gate3a_uid_allocator_state(singleton, last_uuid)
        VALUES (1, ?)
        ON CONFLICT(singleton) DO UPDATE SET last_uuid = excluded.last_uuid
      `).run(compact);
      return `${prefix}_${compact}`;
    }).immediate;
  }

  mint(prefix: string): string {
    if (!/^[a-z]{2,4}$/.test(prefix)) {
      throw new Error(`durable uid prefix is invalid: ${prefix}`);
    }
    return this.#mintInsideTransaction(prefix);
  }

  close(): void {
    this.#database.close();
  }

  #currentTimestamp(): bigint {
    const value = this.#nowMilliseconds();
    if (!Number.isSafeInteger(value) || value < 0 || BigInt(value) > MAX_TIMESTAMP) {
      throw new Error("durable uid clock is outside the UUIDv7 timestamp range");
    }
    return BigInt(value);
  }

  #freshRandomPayload(): bigint {
    const bytes = this.#randomBytes();
    if (bytes.length !== 10) {
      throw new Error("durable uid entropy source must return exactly 10 bytes");
    }
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    return value & MAX_RANDOM_PAYLOAD;
  }
}

function decodeUuidV7(compact: string): UuidV7Parts {
  if (!UUID_V7_PATTERN.test(compact)) {
    throw new Error("durable uid high-water is invalid");
  }
  const timestamp = BigInt(`0x${compact.slice(0, 12)}`);
  const randomA = BigInt(`0x${compact.slice(13, 16)}`);
  const randomBHigh = BigInt(Number.parseInt(compact[16]!, 16) & 0x3);
  const randomBLow = BigInt(`0x${compact.slice(17)}`);
  return {
    timestamp,
    randomPayload: (randomA << 62n) | (randomBHigh << 60n) | randomBLow,
  };
}

function encodeUuidV7(parts: UuidV7Parts): string {
  const randomA = parts.randomPayload >> 62n;
  const randomB = parts.randomPayload & ((1n << 62n) - 1n);
  const variantNibble = 0x8n | (randomB >> 60n);
  return [
    parts.timestamp.toString(16).padStart(12, "0"),
    "7",
    randomA.toString(16).padStart(3, "0"),
    variantNibble.toString(16),
    (randomB & ((1n << 60n) - 1n)).toString(16).padStart(15, "0"),
  ].join("");
}

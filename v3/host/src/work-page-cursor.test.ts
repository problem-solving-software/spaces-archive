import { describe, expect, test } from "bun:test";

import { transportTestUid } from "./transport-test-fixture.ts";
import {
  decodeWorkPageCursor,
  encodeWorkPageCursor,
  InvalidWorkPageCursorError,
  MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
  type WorkPageCursorBinding,
  WORK_LIST_METHODS,
  WORK_LIST_ORDERS,
} from "./work-page-cursor.ts";

const KEY = new Uint8Array(32).fill(0x5c);
const OTHER_KEY = new Uint8Array(32).fill(0x6d);

function binding(
  method: WorkPageCursorBinding["method"],
): WorkPageCursorBinding {
  return {
    method,
    principalUid: transportTestUid("pri", 1),
    revision: 1,
    spaceUid: transportTestUid("spc", 2),
    filter: "",
    order: method === WORK_LIST_METHODS.items
      ? WORK_LIST_ORDERS.items
      : method === WORK_LIST_METHODS.attempts
      ? WORK_LIST_ORDERS.attempts
      : WORK_LIST_ORDERS.snapshot,
  };
}

describe("private authenticated Work page cursors", () => {
  test("round-trips all methods and bounds the maximum legal token", () => {
    const itemBinding = binding(WORK_LIST_METHODS.items);
    const item = encodeWorkPageCursor(KEY, itemBinding, {
      rowCase: "workItem",
      uid: transportTestUid("wrk", 3),
    });
    expect(decodeWorkPageCursor(KEY, item, itemBinding)).toEqual({
      rowCase: "workItem",
      uid: transportTestUid("wrk", 3),
    });

    const attemptBinding = binding(WORK_LIST_METHODS.attempts);
    const attempt = encodeWorkPageCursor(KEY, attemptBinding, {
      rowCase: "workAttempt",
      uid: transportTestUid("run", 4),
    });
    expect(decodeWorkPageCursor(KEY, attempt, attemptBinding)).toEqual({
      rowCase: "workAttempt",
      uid: transportTestUid("run", 4),
    });

    const snapshotBinding = {
      ...binding(WORK_LIST_METHODS.snapshot),
      revision: 0xffff_ffff,
    };
    const snapshots = [
      {
        rowCase: "workItem" as const,
        uid: transportTestUid("wrk", 5),
      },
      {
        rowCase: "workAttempt" as const,
        uid: transportTestUid("run", 6),
      },
      {
        rowCase: "bridge" as const,
        uid: transportTestUid("brg", 7),
      },
    ].map((position) => {
      const token = encodeWorkPageCursor(KEY, snapshotBinding, {
        snapshotSequence: (1n << 64n) - 1n,
        ...position,
      });
      expect(decodeWorkPageCursor(KEY, token, snapshotBinding)).toEqual({
        snapshotSequence: (1n << 64n) - 1n,
        ...position,
      });
      expect(token.length).toBeLessThanOrEqual(
        MAXIMUM_WORK_PAGE_CURSOR_TOKEN.length,
      );
      return token;
    });
    expect(
      Math.max(item.length, attempt.length, ...snapshots.map((token) => token.length)),
    ).toBe(
      MAXIMUM_WORK_PAGE_CURSOR_TOKEN.length,
    );
  });

  test("collapses tampering and every changed query binding", () => {
    const expected = binding(WORK_LIST_METHODS.snapshot);
    const token = encodeWorkPageCursor(KEY, expected, {
      snapshotSequence: 42n,
      rowCase: "workAttempt",
      uid: transportTestUid("run", 6),
    });
    const changed = [
      decodeWorkPageCursor(
        KEY,
        `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`,
        expected,
      ),
      decodeWorkPageCursor(KEY, `${token}=`, expected),
      decodeWorkPageCursor(OTHER_KEY, token, expected),
      decodeWorkPageCursor(KEY, token, {
        ...expected,
        method: WORK_LIST_METHODS.items,
        order: WORK_LIST_ORDERS.items,
      }),
      decodeWorkPageCursor(KEY, token, {
        ...expected,
        principalUid: transportTestUid("pri", 7),
      }),
      decodeWorkPageCursor(KEY, token, {
        ...expected,
        revision: 2,
      }),
      decodeWorkPageCursor(KEY, token, {
        ...expected,
        spaceUid: transportTestUid("spc", 8),
      }),
      decodeWorkPageCursor(KEY, token, {
        ...expected,
        filter: "changed",
      }),
      decodeWorkPageCursor(KEY, token, {
        ...expected,
        order: "changed",
      }),
    ];
    expect(
      changed.every((result) =>
        result instanceof InvalidWorkPageCursorError &&
        result.message === "Work page cursor is invalid for this request"
      ),
    ).toBe(true);
  });

  test("rejects invalid key material, method positions, and oversized input", () => {
    expect(() =>
      encodeWorkPageCursor(
        new Uint8Array(31),
        binding(WORK_LIST_METHODS.items),
        {
          rowCase: "workItem",
          uid: transportTestUid("wrk", 9),
        },
      )
    ).toThrow("at least 32 bytes");
    expect(() =>
      encodeWorkPageCursor(KEY, binding(WORK_LIST_METHODS.items), {
        snapshotSequence: 1n,
        rowCase: "workAttempt",
        uid: transportTestUid("run", 10),
      })
    ).toThrow(InvalidWorkPageCursorError);
    expect(
      decodeWorkPageCursor(
        KEY,
        "A".repeat(MAXIMUM_WORK_PAGE_CURSOR_TOKEN.length + 1),
        binding(WORK_LIST_METHODS.items),
      ),
    ).toBeInstanceOf(InvalidWorkPageCursorError);
  });
});

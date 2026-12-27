import { expect, test } from "bun:test";
import { PairingClaimRateLimiter } from "./pairing-claim-rate-limit.ts";

test("invalid admission and verified retries have independent bounded allowances", () => {
  let now = 0;
  const limiter = new PairingClaimRateLimiter(() => now);
  for (let i = 0; i < 16; i++) expect(limiter.allowInvalidAttempt("channel-a")).toBe(true);
  expect(limiter.allowInvalidAttempt("channel-a")).toBe(false);
  for (let i = 0; i < 60; i++) expect(limiter.allowExactRetry("ceremony-a")).toBe(true);
  expect(limiter.allowExactRetry("ceremony-a")).toBe(false);
  now = 59_999;
  expect(limiter.allowInvalidAttempt("channel-a")).toBe(false);
  now = 60_000;
  expect(limiter.allowInvalidAttempt("channel-a")).toBe(true);
  expect(limiter.allowExactRetry("ceremony-a")).toBe(true);
});

test("new identifiers cannot evict live limits; expired entries are reclaimed", () => {
  let now = 0;
  const limiter = new PairingClaimRateLimiter(() => now);
  for (let i = 0; i < 128; i++) expect(limiter.allowInvalidAttempt(`channel-${i}`)).toBe(true);
  expect(limiter.allowInvalidAttempt("overflow")).toBe(false);
  expect(limiter.allowExactRetry("accepted")).toBe(true);
  now = 60_000;
  expect(limiter.allowInvalidAttempt("overflow")).toBe(true);
});

test("invalid identifiers and clock rollback cannot reset a quota", () => {
  let now = 100;
  const limiter = new PairingClaimRateLimiter(() => now);
  expect(limiter.allowInvalidAttempt("")).toBe(false);
  expect(limiter.allowInvalidAttempt("x".repeat(129))).toBe(false);
  expect(limiter.allowInvalidAttempt("valid")).toBe(true);
  now = 99;
  expect(limiter.allowInvalidAttempt("valid")).toBe(false);
  now = Number.NaN;
  expect(limiter.allowExactRetry("accepted")).toBe(false);
  now = 100;
  for (let i = 0; i < 15; i++) expect(limiter.allowInvalidAttempt("valid")).toBe(true);
  expect(limiter.allowInvalidAttempt("valid")).toBe(false);
});

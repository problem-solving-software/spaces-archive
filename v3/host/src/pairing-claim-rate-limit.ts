type Bucket = { startedAt: number; count: number };
const WINDOW_MS = 60_000;
const MAX_BUCKETS = 128;

/** Host-process admission budget. Carrier-wide limits must also bound work before parsing.
 * Use transport-owned channel identities for invalid attempts; call allowExactRetry only after
 * constant-time token AND full-claim equality. Neither lane authorizes a claim or changes a record.
 */
export class PairingClaimRateLimiter {
  private readonly invalid = new Map<string, Bucket>();
  private readonly retries = new Map<string, Bucket>();
  private lastTime = 0;

  constructor(private readonly clock: () => number = () => performance.now()) {}

  allowInvalidAttempt(channelRef: string): boolean {
    return this.take(this.invalid, channelRef, 16);
  }

  allowExactRetry(ceremonyUid: string): boolean {
    return this.take(this.retries, ceremonyUid, 60);
  }

  private take(buckets: Map<string, Bucket>, key: string, limit: number): boolean {
    if (key.length === 0 || key.length > 128) return false;
    const now = this.clock();
    if (!Number.isFinite(now) || now < this.lastTime) return false;
    this.lastTime = now;
    let bucket = buckets.get(key);
    if (bucket !== undefined && now - bucket.startedAt >= WINDOW_MS) {
      buckets.delete(key);
      bucket = undefined;
    }
    if (bucket === undefined) {
      // Refuse new identities at capacity without evicting any active quota.
      if (buckets.size >= MAX_BUCKETS) {
        for (const [identifier, entry] of buckets) {
          if (now - entry.startedAt >= WINDOW_MS) buckets.delete(identifier);
        }
      }
      if (buckets.size >= MAX_BUCKETS) return false;
      bucket = { startedAt: now, count: 0 };
      buckets.set(key, bucket);
    }
    if (bucket.count >= limit) return false;
    bucket.count++;
    return true;
  }
}

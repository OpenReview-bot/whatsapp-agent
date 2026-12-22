/**
 * #448 L2: per-key token bucket for the public v1 API. A scoped key gets a
 * generous steady rate with a burst of one minute's allowance; past it the
 * route answers 429 with Retry-After. The bucket lives in process memory: a
 * restart refills every key to one minute's budget, which bounds what a
 * restart can buy an abusive key.
 */

export const V1_DEFAULT_REQUESTS_PER_MINUTE = 120;
const MAX_TRACKED_KEYS = 10_000;

export type RateDecision = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

export class ApiKeyRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perMs: number;

  constructor(
    private readonly perMinute = V1_DEFAULT_REQUESTS_PER_MINUTE,
    private readonly now: () => number = Date.now,
  ) {
    this.perMs = perMinute / 60_000;
  }

  take(keyId: string): RateDecision {
    const at = this.now();
    const previous = this.buckets.get(keyId);
    const refilled = previous
      ? Math.min(this.perMinute, previous.tokens + Math.max(0, at - previous.at) * this.perMs)
      : this.perMinute;
    if (refilled < 1) {
      this.buckets.set(keyId, { tokens: refilled, at });
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - refilled) / this.perMs / 1000)) };
    }
    // Re-insert so the map stays in least-recently-used order for eviction.
    this.buckets.delete(keyId);
    this.buckets.set(keyId, { tokens: refilled - 1, at });
    if (this.buckets.size > MAX_TRACKED_KEYS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    return { ok: true, remaining: Math.floor(refilled - 1) };
  }
}

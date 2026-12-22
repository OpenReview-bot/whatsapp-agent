import type { CircuitBreakerState, CircuitBreakerStats } from './types';

export class HedgedRequestCancelled extends Error {
  constructor() { super('Cancelled after another target succeeded'); }
}

export interface CircuitBreakerOptions {
  targetId: string;
  failureThreshold?: number;
  cooldownMs?: number;
}

export class CircuitBreaker {
  readonly targetId: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  private state: CircuitBreakerState = 'CLOSED';
  // #222: while HALF_OPEN, exactly one probe may be in flight; concurrent
  // callers are rejected instead of stampeding a recovering target.
  private probeInFlight = false;
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private totalCalls = 0;
  private totalFailures = 0;
  private lastFailureTime?: number;
  private lastSuccessTime?: number;

  constructor(options: CircuitBreakerOptions) {
    this.targetId = options.targetId;
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 10_000;
  }

  getState(): CircuitBreakerState {
    if (this.state === 'OPEN' && this.lastFailureTime) {
      const elapsed = Date.now() - this.lastFailureTime;
      if (elapsed >= this.cooldownMs) {
        this.state = 'HALF_OPEN';
      }
    }
    return this.state;
  }

  canExecute(): boolean {
    const s = this.getState();
    return s === 'CLOSED' || (s === 'HALF_OPEN' && !this.probeInFlight);
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.getState();
    if (state === 'OPEN') {
      const remaining = this.lastFailureTime ? Math.max(0, this.cooldownMs - (Date.now() - this.lastFailureTime)) : this.cooldownMs;
      throw new Error(`Circuit breaker OPEN for target '${this.targetId}'. Cooldown remaining: ${remaining}ms`);
    }
    // Only the invocation that claimed the probe lease may release it: a CLOSED-path call or a
    // cancelled hedge sibling settling later must not free a probe that is still pending.
    let ownsProbeLease = false;
    if (state === 'HALF_OPEN') {
      // Single-probe lease: check-and-set is synchronous before any await,
      // so concurrent callers cannot both claim the probe slot.
      if (this.probeInFlight) {
        throw new Error(`Circuit breaker HALF_OPEN for target '${this.targetId}': probe already in flight`);
      }
      this.probeInFlight = true;
      ownsProbeLease = true;
    }

    this.totalCalls++;
    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      if (!(err instanceof HedgedRequestCancelled)) this.recordFailure();
      throw err;
    } finally {
      if (ownsProbeLease) this.probeInFlight = false;
    }
  }

  private recordSuccess(): void {
    this.lastSuccessTime = Date.now();
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses++;

    if (this.state === 'HALF_OPEN') {
      this.state = 'CLOSED';
    }
  }

  private recordFailure(): void {
    this.lastFailureTime = Date.now();
    this.totalFailures++;
    this.consecutiveSuccesses = 0;
    this.consecutiveFailures++;

    if (this.state === 'CLOSED' && this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
    } else if (this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
    }
  }

  reset(): void {
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.lastFailureTime = undefined;
  }

  getStats(): CircuitBreakerStats {
    const currentState = this.getState();
    const remaining = (currentState === 'OPEN' && this.lastFailureTime)
      ? Math.max(0, this.cooldownMs - (Date.now() - this.lastFailureTime))
      : 0;

    return {
      targetId: this.targetId,
      state: currentState,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      cooldownRemainingMs: remaining
    };
  }
}

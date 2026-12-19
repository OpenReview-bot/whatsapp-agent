export type RunBrakeState = 'closed' | 'open' | 'half_open';

export type RunOutcomeKind = 'healthy' | 'failed_before_start' | 'provider_refusal' | 'neutral';

export interface RunOutcomeEvent {
  runId: string;
  at: number;
  outcome: RunOutcomeKind;
  /** Owner-initiated retries and manual turns never trip or get blocked by the brake. */
  isOwnerInitiated?: boolean;
  /** Server-restart/SIGTERM failures are neutral so rollouts do not open the brake. */
  isRestartFailure?: boolean;
  detail?: string;
}

export interface RunBrakeConfig {
  windowMs?: number;
  minCounted?: number;
  failureShare?: number;
  consecutiveProviderRefusals?: number;
  minOpenMs?: number;
  probeIntervalMs?: number;
  probeSuccessesToClose?: number;
  releaseInitialRatePerWindow?: number;
  releaseWindowMs?: number;
}

export interface RunBrakeSnapshot {
  workspaceId: string;
  state: RunBrakeState;
  reason?: string;
  openedAt: number | null;
  nextProbeAt: number | null;
  probeRunId: string | null;
  probeSuccesses: number;
  consecutiveProviderRefusals: number;
  recentCounted: number;
  recentFailures: number;
  updatedAt: number;
}

export interface RunAdmissionDecision {
  allowed: boolean;
  state: RunBrakeState;
  role: 'normal' | 'owner_bypass' | 'probe' | 'blocked';
  reason?: string;
}

const DEFAULTS: Required<RunBrakeConfig> = {
  windowMs: 10 * 60_000,
  minCounted: 12,
  failureShare: 0.8,
  consecutiveProviderRefusals: 5,
  minOpenMs: 2 * 60_000,
  probeIntervalMs: 60_000,
  probeSuccessesToClose: 2,
  releaseInitialRatePerWindow: 2,
  releaseWindowMs: 60_000,
};

const MAX_HISTORY_EVENTS = 500;

/**
 * 3-state autonomous run brake (closed / open / half_open).
 * Protects autonomous loops from cascading provider failures or retry storms
 * while keeping owner-initiated turns unblocked and ignoring server restarts.
 */
export class AutonomousRunBrake {
  readonly workspaceId: string;
  private readonly config: Required<RunBrakeConfig>;
  private state: RunBrakeState = 'closed';
  private reason: string | undefined;
  private openedAt: number | null = null;
  private nextProbeAt: number | null = null;
  private probeRunId: string | null = null;
  private probeSuccesses = 0;
  private consecutiveRefusals = 0;
  private updatedAt: number;
  private readonly history: Array<{ at: number; outcome: RunOutcomeKind }> = [];

  constructor(workspaceId = 'default', config: RunBrakeConfig = {}, now = Date.now()) {
    this.workspaceId = workspaceId;
    this.config = { ...DEFAULTS, ...config };
    this.updatedAt = now;
  }

  private pruneHistory(now: number): void {
    const cutoff = now - this.config.windowMs;
    while (this.history.length > 0 && (this.history[0]?.at ?? 0) < cutoff) {
      this.history.shift();
    }
  }

  private countedWindowStats(now: number): { counted: number; failures: number } {
    this.pruneHistory(now);
    let counted = 0;
    let failures = 0;
    for (const item of this.history) {
      if (item.outcome === 'neutral') continue;
      counted += 1;
      if (item.outcome === 'failed_before_start' || item.outcome === 'provider_refusal') {
        failures += 1;
      }
    }
    return { counted, failures };
  }

  private trip(reason: string, now: number): void {
    this.state = 'open';
    this.reason = reason;
    this.openedAt = now;
    this.nextProbeAt = now + Math.max(this.config.minOpenMs, this.config.probeIntervalMs);
    this.probeRunId = null;
    this.probeSuccesses = 0;
    this.updatedAt = now;
  }

  canAdmit(runId: string, options?: { isOwnerInitiated?: boolean; now?: number }): RunAdmissionDecision {
    const now = options?.now ?? Date.now();
    if (options?.isOwnerInitiated) {
      return { allowed: true, state: this.state, role: 'owner_bypass' };
    }

    if (this.state === 'closed') {
      return { allowed: true, state: 'closed', role: 'normal' };
    }

    if (this.state === 'open') {
      if (this.nextProbeAt !== null && now >= this.nextProbeAt) {
        this.state = 'half_open';
        this.probeRunId = runId;
        this.updatedAt = now;
        return { allowed: true, state: 'half_open', role: 'probe' };
      }
      return {
        allowed: false,
        state: 'open',
        role: 'blocked',
        reason: this.reason ?? 'autonomous_run_brake_open',
      };
    }

    // half_open: allow only the single active probe (or claim a new probe if idle)
    if (this.probeRunId === null) {
      this.probeRunId = runId;
      this.updatedAt = now;
      return { allowed: true, state: 'half_open', role: 'probe' };
    }
    if (this.probeRunId === runId) {
      return { allowed: true, state: 'half_open', role: 'probe' };
    }
    return {
      allowed: false,
      state: 'half_open',
      role: 'blocked',
      reason: 'probe_in_flight',
    };
  }

  recordOutcome(event: RunOutcomeEvent): RunBrakeSnapshot {
    const now = event.at;
    this.updatedAt = now;

    if (event.isOwnerInitiated || event.isRestartFailure || event.outcome === 'neutral') {
      return this.snapshot(now);
    }

    if (this.state === 'half_open') {
      if (this.probeRunId !== null && this.probeRunId !== event.runId) {
        return this.snapshot(now);
      }
      this.probeRunId = null;
      if (event.outcome === 'healthy') {
        this.probeSuccesses += 1;
        if (this.probeSuccesses >= this.config.probeSuccessesToClose) {
          this.reset(now);
        } else {
          this.nextProbeAt = now + this.config.probeIntervalMs;
        }
      } else {
        this.trip(event.detail ?? 'half_open_probe_failed', now);
      }
      return this.snapshot(now);
    }

    if (event.outcome === 'provider_refusal') {
      this.consecutiveRefusals += 1;
    } else if (event.outcome === 'healthy') {
      this.consecutiveRefusals = 0;
    }

    if (this.history.length >= MAX_HISTORY_EVENTS) {
      this.history.shift();
    }
    this.history.push({ at: now, outcome: event.outcome });

    if (this.state === 'closed') {
      if (this.consecutiveRefusals >= this.config.consecutiveProviderRefusals) {
        this.trip(`consecutive_provider_refusals:${this.consecutiveRefusals}`, now);
        return this.snapshot(now);
      }
      const { counted, failures } = this.countedWindowStats(now);
      if (counted >= this.config.minCounted && failures / counted >= this.config.failureShare) {
        this.trip(`failure_share:${failures}/${counted}`, now);
      }
    }

    return this.snapshot(now);
  }

  reset(now = Date.now()): RunBrakeSnapshot {
    this.state = 'closed';
    this.reason = undefined;
    this.openedAt = null;
    this.nextProbeAt = null;
    this.probeRunId = null;
    this.probeSuccesses = 0;
    this.consecutiveRefusals = 0;
    this.history.length = 0;
    this.updatedAt = now;
    return this.snapshot(now);
  }

  snapshot(now = Date.now()): RunBrakeSnapshot {
    const { counted, failures } = this.countedWindowStats(now);
    return {
      workspaceId: this.workspaceId,
      state: this.state,
      reason: this.reason,
      openedAt: this.openedAt,
      nextProbeAt: this.nextProbeAt,
      probeRunId: this.probeRunId,
      probeSuccesses: this.probeSuccesses,
      consecutiveProviderRefusals: this.consecutiveRefusals,
      recentCounted: counted,
      recentFailures: failures,
      updatedAt: this.updatedAt,
    };
  }
}

import { describe, expect, it } from 'bun:test';
import { AutonomousRunBrake } from '../src/agent/run-brake';

describe('AutonomousRunBrake (3-state circuit breaker)', () => {
  it('trips on consecutive provider refusals and bypasses owner-initiated wakes', () => {
    const brake = new AutonomousRunBrake('default', {
      consecutiveProviderRefusals: 3,
      minOpenMs: 60_000,
      probeIntervalMs: 30_000,
    }, 0);

    brake.recordOutcome({ runId: 'r1', at: 1_000, outcome: 'provider_refusal' });
    brake.recordOutcome({ runId: 'r2', at: 2_000, outcome: 'provider_refusal' });
    const tripped = brake.recordOutcome({ runId: 'r3', at: 3_000, outcome: 'provider_refusal' });

    expect(tripped.state).toBe('open');
    expect(brake.canAdmit('r4', { now: 10_000 }).allowed).toBe(false);
    expect(brake.canAdmit('owner-1', { isOwnerInitiated: true, now: 10_000 })).toEqual({
      allowed: true,
      state: 'open',
      role: 'owner_bypass',
    });
  });

  it('ignores server restart failures and owner runs when computing failure share', () => {
    const brake = new AutonomousRunBrake('default', {
      minCounted: 4,
      failureShare: 0.75,
    }, 0);

    for (let i = 0; i < 6; i += 1) {
      brake.recordOutcome({ runId: `rst-${i}`, at: i * 1_000, outcome: 'failed_before_start', isRestartFailure: true });
      brake.recordOutcome({ runId: `own-${i}`, at: i * 1_000, outcome: 'provider_refusal', isOwnerInitiated: true });
    }
    expect(brake.snapshot(10_000).state).toBe('closed');
    expect(brake.snapshot(10_000).recentCounted).toBe(0);
  });

  it('transitions open -> half_open -> closed after required probe successes', () => {
    const brake = new AutonomousRunBrake('default', {
      consecutiveProviderRefusals: 2,
      minOpenMs: 10_000,
      probeIntervalMs: 10_000,
      probeSuccessesToClose: 2,
    }, 0);

    brake.recordOutcome({ runId: 'f1', at: 0, outcome: 'provider_refusal' });
    brake.recordOutcome({ runId: 'f2', at: 1_000, outcome: 'provider_refusal' });
    expect(brake.snapshot(2_000).state).toBe('open');

    const probe1 = brake.canAdmit('p1', { now: 12_000 });
    expect(probe1).toEqual({ allowed: true, state: 'half_open', role: 'probe' });
    expect(brake.canAdmit('concurrent', { now: 12_001 }).allowed).toBe(false);

    brake.recordOutcome({ runId: 'p1', at: 13_000, outcome: 'healthy' });
    expect(brake.snapshot(13_000).state).toBe('half_open');

    const probe2 = brake.canAdmit('p2', { now: 14_000 });
    expect(probe2.role).toBe('probe');
    const closed = brake.recordOutcome({ runId: 'p2', at: 15_000, outcome: 'healthy' });
    expect(closed.state).toBe('closed');
  });
});

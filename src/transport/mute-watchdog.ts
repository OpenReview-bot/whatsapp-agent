import {
  RECYCLE_WINDOW_MS,
  WATCHDOG_SWEEP_MS,
  evaluateMuteSignal,
  evaluateStuckConnecting,
  planRecycle,
  type MuteEvaluation,
  type MuteSendEvidence,
  type RecyclePlan,
} from './mute-signal';
import type { TransportHealthStore } from './transport-health-store';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

export interface WatchdogAlert {
  kind: 'mute' | 'stuck-connecting';
  episodeStartedAt: number;
  episodeAgeMs: number;
  attemptsInWindow: number;
}

export interface MuteWatchdogDeps {
  mode: 'baileys' | 'meta-cloud';
  store: TransportHealthStore;
  /** Send evidence from the ledger: ack-0 candidates and Meta transport failures. */
  getEvidence: (now: number) => {
    sends: readonly MuteSendEvidence[];
    transportFailures: readonly { failedAt: number }[];
  };
  /** Baileys only: recycle the socket without flushing credentials. Absent in Meta mode. */
  recycle?: () => Promise<boolean>;
  onAlert: (alert: WatchdogAlert) => void;
  onAlertResolved: () => void;
  now?: () => number;
}

export type WatchdogAction = 'none' | 'recycled' | 'recycle-blocked' | 'alert-raised' | 'alert-resolved';

export interface WatchdogOutcome {
  action: WatchdogAction;
  evaluation: MuteEvaluation;
  stuckConnecting: boolean;
  plan?: RecyclePlan;
}

/**
 * #451: the silent-dead session watchdog. Every sweep it evaluates the pure
 * mute signal against durable facts; a mute (or stuck-connecting) Baileys
 * socket is recycled through the client's generation machinery — never with
 * a credential flush (FL-055) — at most twice an hour. When the cap is
 * exhausted the operator gets one deduped alert, auto-resolved by the next
 * inbound message or receipt. Meta mode has no socket to recycle, so the
 * same signal raises the alert directly. The attempt is recorded before the
 * recycle runs, so a crash mid-recycle still consumes cap budget.
 */
export class MuteWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;

  constructor(private readonly deps: MuteWatchdogDeps) {}

  start(intervalMs = WATCHDOG_SWEEP_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweep().catch((err: unknown) => {
        logEvent('warn', 'transport_watchdog_sweep_failed', { error: describeErrorDetail(err) });
      });
    }, intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async sweep(): Promise<WatchdogOutcome> {
    if (this.sweeping) {
      const now = this.now();
      return { action: 'none', evaluation: this.evaluate(now).evaluation, stuckConnecting: false };
    }
    this.sweeping = true;
    try {
      return await this.sweepOnce();
    } finally {
      this.sweeping = false;
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private evaluate(now: number): { evaluation: MuteEvaluation; stuckConnecting: boolean; state: string } {
    const snapshot = this.deps.store.snapshot();
    const evidence = this.deps.getEvidence(now);
    const evaluation = evaluateMuteSignal({
      now,
      mode: this.deps.mode,
      state: snapshot.state,
      connectedSince: snapshot.stateChangedAt > 0 ? snapshot.stateChangedAt : null,
      lastInboundAt: snapshot.lastInboundAt,
      lastReceiptAt: snapshot.lastReceiptAt,
      sends: evidence.sends,
      transportFailures: evidence.transportFailures,
    });
    const stuck = evaluateStuckConnecting({ now, state: snapshot.state, stateChangedAt: snapshot.stateChangedAt });
    return { evaluation, stuckConnecting: stuck.stuck, state: snapshot.state };
  }

  private async sweepOnce(): Promise<WatchdogOutcome> {
    const now = this.now();
    const snapshot = this.deps.store.snapshot();
    const { evaluation, stuckConnecting, state } = this.evaluate(now);

    // Auto-resolve: a confirmation newer than the alert's episode proves the
    // channel moves again, whatever the current evaluation says.
    if (snapshot.alertActiveSince !== null &&
        evaluation.lastConfirmationAt !== null &&
        snapshot.alertEpisodeStartedAt !== null &&
        evaluation.lastConfirmationAt > snapshot.alertEpisodeStartedAt) {
      if (this.deps.store.resolveAlert()) {
        logEvent('info', 'transport_alert_resolved', { episodeAgeMs: evaluation.episodeAgeMs });
        this.deps.onAlertResolved();
        return { action: 'alert-resolved', evaluation, stuckConnecting };
      }
    }

    if (!evaluation.mute && !stuckConnecting) {
      return { action: 'none', evaluation, stuckConnecting };
    }

    const kind: WatchdogAlert['kind'] = evaluation.mute ? 'mute' : 'stuck-connecting';
    const episodeStartedAt = evaluation.episodeStartedAt ?? snapshot.stateChangedAt;

    if (this.deps.mode === 'meta-cloud' || !this.deps.recycle) {
      return { action: this.raiseAlert(kind, episodeStartedAt, evaluation, 0), evaluation, stuckConnecting };
    }

    const attempts = this.deps.store.recycleAttempts(now - RECYCLE_WINDOW_MS);
    const plan = planRecycle({ now, state, stuckConnecting, attempts });
    if (!plan.allowed) {
      if (plan.reason === 'cap-exhausted') {
        return { action: this.raiseAlert(kind, episodeStartedAt, evaluation, plan.attemptsInWindow), evaluation, stuckConnecting, plan };
      }
      return { action: 'none', evaluation, stuckConnecting, plan };
    }

    this.deps.store.recordRecycleAttempt(now, kind);
    logEvent('warn', 'transport_watchdog_recycle', {
      kind, episodeAgeMs: evaluation.episodeAgeMs, attemptsInWindow: plan.attemptsInWindow + 1,
    });
    let recycled = false;
    try {
      recycled = await this.deps.recycle();
    } catch (err) {
      logEvent('warn', 'transport_watchdog_recycle_failed', { error: describeErrorDetail(err) });
    }
    return { action: recycled ? 'recycled' : 'recycle-blocked', evaluation, stuckConnecting, plan };
  }

  private raiseAlert(
    kind: WatchdogAlert['kind'],
    episodeStartedAt: number,
    evaluation: MuteEvaluation,
    attemptsInWindow: number,
  ): WatchdogAction {
    const now = this.now();
    if (!this.deps.store.raiseAlert(episodeStartedAt, now)) return 'none';
    logEvent('warn', 'transport_alert_raised', { kind, episodeAgeMs: evaluation.episodeAgeMs, attemptsInWindow });
    this.deps.onAlert({ kind, episodeStartedAt, episodeAgeMs: evaluation.episodeAgeMs, attemptsInWindow });
    return 'alert-raised';
  }
}

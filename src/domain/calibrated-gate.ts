/**
 * #297 activation (maintainer picks 1A + 2A + 3A, confidence-only).
 *
 * The shadow calibrator (#690) finds, per intent, the lowest confidence
 * threshold whose Wilson upper bound on owner edits/rejections meets the
 * target error rate. This module lets that candidate reach the autopilot
 * gate, under four rules:
 *
 * - Off unless the owner enables the intent (`calibratedGateIntents`).
 * - Raise-only: the effective threshold is max(configured minimum,
 *   candidate). A candidate can tighten the gate; it never loosens it.
 * - 50 owner-labelled outcomes per intent before anything applies, and
 *   edits count as misses (the shadow population already does both).
 * - Any other state (insufficient data, no qualifying threshold, a
 *   failed read) falls back to the configured threshold unchanged.
 */

import type { ShadowCalibrationReport, ShadowCalibrationScope } from './draft-outcomes';

export const CALIBRATED_GATE_MIN_SAMPLE = 50;
export const CALIBRATED_GATE_DEFAULT_TARGET_ERROR_RATE = 0.05;
export const CALIBRATED_GATE_CACHE_MS = 10 * 60_000;
export const CALIBRATED_GATE_MAX_INTENTS = 50;
export const CALIBRATED_GATE_INTENT = /^[a-z0-9][a-z0-9_:.-]{0,63}$/;

export type CalibratedGateState = 'not_enabled' | 'active' | 'clamped' | 'insufficient_data' | 'no_qualifying_threshold' | 'unavailable';

export interface CalibratedThreshold {
  threshold: number;
  applied: boolean;
  state: CalibratedGateState;
  candidate: number | null;
  decided: number;
}

export function isCalibratedGateIntents(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= CALIBRATED_GATE_MAX_INTENTS &&
    value.every((intent) => typeof intent === 'string' && CALIBRATED_GATE_INTENT.test(intent)) &&
    new Set(value).size === value.length;
}

export function isCalibratedGateTargetErrorRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.01 && value <= 0.2;
}

/** Pure resolution from one shadow scope; raise-only by construction. */
export function resolveCalibratedThreshold(
  baseThreshold: number,
  scope: Pick<ShadowCalibrationScope, 'status' | 'decided' | 'candidateThreshold'> | undefined,
): CalibratedThreshold {
  if (!scope) return { threshold: baseThreshold, applied: false, state: 'insufficient_data', candidate: null, decided: 0 };
  const base = { threshold: baseThreshold, applied: false, candidate: scope.candidateThreshold, decided: scope.decided };
  if (scope.decided < CALIBRATED_GATE_MIN_SAMPLE || scope.status === 'insufficient_data') {
    return { ...base, state: 'insufficient_data' };
  }
  if (scope.status !== 'candidate_found' || scope.candidateThreshold === null) {
    return { ...base, state: 'no_qualifying_threshold' };
  }
  if (scope.candidateThreshold <= baseThreshold) return { ...base, state: 'clamped' };
  return { ...base, threshold: scope.candidateThreshold, applied: true, state: 'active' };
}

export interface CalibratedGateSettings {
  enabledIntents: readonly string[];
  targetErrorRate: number;
}

export type ShadowReportReader = (options: { brandId: string; targetErrorRate: number; currentThreshold: number }) => ShadowCalibrationReport;

/**
 * Per-turn lookup with a short cache, so a busy chat does not rescan the
 * outcome table on every message. The cache key carries everything the
 * answer depends on, so a settings change is honoured immediately.
 */
export class CalibratedGate {
  private cache = new Map<string, { at: number; report: ShadowCalibrationReport }>();

  constructor(private readonly read: ShadowReportReader, private readonly now: () => number = Date.now) {}

  thresholdFor(input: { brandId: string; intent: string; baseThreshold: number; settings: CalibratedGateSettings }): CalibratedThreshold {
    const { brandId, intent, baseThreshold, settings } = input;
    if (!settings.enabledIntents.includes(intent)) {
      return { threshold: baseThreshold, applied: false, state: 'not_enabled', candidate: null, decided: 0 };
    }
    try {
      const key = `${brandId}\u0000${settings.targetErrorRate}\u0000${baseThreshold}`;
      const at = this.now();
      let entry = this.cache.get(key);
      if (!entry || at - entry.at > CALIBRATED_GATE_CACHE_MS) {
        entry = { at, report: this.read({ brandId, targetErrorRate: settings.targetErrorRate, currentThreshold: baseThreshold }) };
        this.cache.set(key, entry);
      }
      return resolveCalibratedThreshold(baseThreshold, entry.report.intents.find((scope) => scope.intent === intent));
    } catch {
      return { threshold: baseThreshold, applied: false, state: 'unavailable', candidate: null, decided: 0 };
    }
  }

  /** Outcomes changed in bulk (import, reset): drop cached reports. */
  invalidate(): void {
    this.cache.clear();
  }
}

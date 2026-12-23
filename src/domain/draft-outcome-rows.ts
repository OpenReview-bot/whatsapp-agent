import type { Database } from 'bun:sqlite';
import {
  isRecord,
  readSqliteRow,
} from './sqlite-values';
import {
  DRAFT_CALIBRATION_MIN_SAMPLE,
  SHADOW_DEFAULT_TARGET_ERROR_RATE,
  buildShadowScope,
  clampConfidence,
  type ShadowCounts,
  wilsonLowerBound,
} from './draft-shadow-math';
import {
  type DraftCalibrationBucket,
  type DraftDecisionFeatures,
  type ShadowCalibrationScope,
} from './draft-outcome-types';

/** #270: calibration bucket edges, feature parsing and the SQL row helpers for DraftOutcomeStore, split out of draft-outcomes.ts. */

export const BUCKET_EDGES = [0, 0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1] as const;

export function parseFeatures(value: unknown): DraftDecisionFeatures {
  if (typeof value !== 'string' || value.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return {};
    const bool = (key: string): boolean | undefined => (typeof parsed[key] === 'boolean' ? parsed[key] : undefined);
    const num = (key: string): number | undefined => (typeof parsed[key] === 'number' ? parsed[key] : undefined);
    const str = (key: string): string | undefined => (typeof parsed[key] === 'string' ? parsed[key] : undefined);
    return {
      model: str('model'),
      claimGateHeld: bool('claimGateHeld'),
      claimGateUnverified: num('claimGateUnverified'),
      checksHeld: bool('checksHeld'),
      groupIntervention: str('groupIntervention'),
      customerStatePresent: bool('customerStatePresent'),
      worldGateDowngraded: bool('worldGateDowngraded'),
      toolDraft: bool('toolDraft'),
      deterministic: bool('deterministic'),
      interactive: bool('interactive'),
      replyChars: num('replyChars'),
    };
  } catch {
    return {};
  }
}

export function bucketIndex(confidence: number): number {
  const clamped = clampConfidence(confidence);
  let index = 0;
  BUCKET_EDGES.forEach((edge, i) => {
    if (i < BUCKET_EDGES.length - 1 && clamped >= edge) index = i;
  });
  return index;
}

export function emptyBuckets(): DraftCalibrationBucket[] {
  const buckets: DraftCalibrationBucket[] = [];
  for (let i = 0; i < BUCKET_EDGES.length - 1; i++) {
    const min = BUCKET_EDGES[i];
    const max = BUCKET_EDGES[i + 1];
    if (min === undefined || max === undefined) throw new Error('bucket edge out of range');
    buckets.push({ min, max, decided: 0, acceptedAsIs: 0, acceptedEdited: 0, rejected: 0, acceptanceRate: null, wilsonLowerBound: 0 });
  }
  return buckets;
}

export type SqlRow = Record<string, unknown>;

export function getRow(db: Database, sql: string, params: Array<string | number | null>): SqlRow | null {
  const row: unknown = db.query(sql).get(...params);
  return row === null ? null : readSqliteRow(row);
}

export function allRows(db: Database, sql: string, params: Array<string | number | null>): SqlRow[] {
  const rows: unknown[] = db.query(sql).all(...params);
  return rows.map(readSqliteRow);
}

export function finishBuckets(buckets: DraftCalibrationBucket[]): DraftCalibrationBucket[] {
  for (const bucket of buckets) {
    bucket.acceptanceRate = bucket.decided > 0 ? bucket.acceptedAsIs / bucket.decided : null;
    bucket.wilsonLowerBound = wilsonLowerBound(bucket.acceptedAsIs, bucket.decided);
  }
  return buckets;
}

/** Scores the shadow thresholds over one scope's per-bucket counts, with the readout defaults. */
export function evaluateBucketCounts(buckets: Map<number, { decided: number; asIs: number }>): ShadowCalibrationScope {
  let decided = 0;
  let asIs = 0;
  for (const counts of buckets.values()) {
    decided += counts.decided;
    asIs += counts.asIs;
  }
  const countAt = (threshold: number): ShadowCounts => {
    let sample = 0;
    let errors = 0;
    buckets.forEach((counts, index) => {
      const min = BUCKET_EDGES[index];
      if (min !== undefined && min >= threshold) {
        sample += counts.decided;
        errors += counts.decided - counts.asIs;
      }
    });
    return { sample, errors };
  };
  return buildShadowScope(null, decided, asIs, countAt, {
    targetErrorRate: SHADOW_DEFAULT_TARGET_ERROR_RATE,
    currentThreshold: 0.75,
    minSample: DRAFT_CALIBRATION_MIN_SAMPLE,
  });
}

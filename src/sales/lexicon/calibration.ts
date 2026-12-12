import { classifyIntent, scoreIntent } from './index';
import type { IntentLabel, IntentThresholds } from './types';

export const INTENT_LABELS: readonly IntentLabel[] = ['buy', 'churn', 'neutral'];

/** Lowest macro F1 any dialect may report on the calibration set before CI fails. */
export const MACRO_F1_FLOOR = 0.85;
/**
 * Lowest macro F1 on the held-out set: just under today's worst dialect
 * (English, 0.429 when the packs were frozen), so a change that loses held-out
 * cases fails CI. The packs are never tuned against this set.
 */
export const HOLDOUT_MACRO_F1_FLOOR = 0.42;
/**
 * Lowest share of calibration fixtures on which computePredictiveScore itself
 * lands on the fixture label (0.697 to 0.703 when this was set). It is lower
 * than the message-level score because the chat cutoffs wait for silence
 * before calling a single exit churn_risk.
 */
export const DASHBOARD_AGREEMENT_FLOOR = 0.65;

export interface LabeledUtterance {
  readonly text: string;
  readonly label: IntentLabel;
}

export interface LabelMetrics {
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
}

export interface DialectReport {
  /** confusion[expected][predicted] */
  readonly confusion: Record<IntentLabel, Record<IntentLabel, number>>;
  readonly perLabel: Record<IntentLabel, LabelMetrics>;
  readonly macroF1: number;
  readonly misses: ReadonlyArray<{ text: string; expected: IntentLabel; predicted: IntentLabel }>;
}

/** Thresholds tried, in hundredths, from 0.05 to 0.60. */
const GRID_STEP = 5;
const GRID_STEPS = 12;
const GRID = Array.from({ length: GRID_STEPS }, (_, index) => (index + 1) * GRID_STEP);
export const GRID_MIN = GRID_STEP / 100;
export const GRID_MAX = (GRID_STEP * GRID_STEPS) / 100;

function isIntentLabel(value: unknown): value is IntentLabel {
  return value === 'buy' || value === 'churn' || value === 'neutral';
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function emptyConfusion(): Record<IntentLabel, Record<IntentLabel, number>> {
  return {
    buy: { buy: 0, churn: 0, neutral: 0 },
    churn: { buy: 0, churn: 0, neutral: 0 },
    neutral: { buy: 0, churn: 0, neutral: 0 }
  };
}

/** Parses one JSONL fixture file: one `{ "text": ..., "label": ... }` per line. */
export function parseFixture(raw: string, source: string): LabeledUtterance[] {
  return raw
    .split('\n')
    .map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0)
    .map(({ line, index }) => {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) throw new Error(`${source}:${index + 1} is not an object`);
      const text: unknown = Reflect.get(parsed, 'text');
      const label: unknown = Reflect.get(parsed, 'label');
      if (typeof text !== 'string' || !text.trim() || !isIntentLabel(label)) {
        throw new Error(`${source}:${index + 1} needs a text and a label of buy, churn or neutral`);
      }
      return { text, label };
    });
}

interface ScoredUtterance extends LabeledUtterance {
  readonly buy: number;
  readonly churn: number;
}

function scoreRows(rows: readonly LabeledUtterance[]): ScoredUtterance[] {
  return rows.map((row) => {
    const { buy, churn } = scoreIntent(row.text);
    return { text: row.text, label: row.label, buy, churn };
  });
}

function labelMetrics(confusion: Record<IntentLabel, Record<IntentLabel, number>>, label: IntentLabel): LabelMetrics {
  const truePositive = confusion[label][label];
  const predictedCount = INTENT_LABELS.reduce((sum, expected) => sum + confusion[expected][label], 0);
  const actualCount = INTENT_LABELS.reduce((sum, predicted) => sum + confusion[label][predicted], 0);
  const precision = predictedCount === 0 ? 0 : truePositive / predictedCount;
  const recall = actualCount === 0 ? 0 : truePositive / actualCount;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision: round(precision), recall: round(recall), f1: round(f1) };
}

function evaluateScored(rows: readonly ScoredUtterance[], thresholds: IntentThresholds): DialectReport {
  const confusion = emptyConfusion();
  const misses: Array<{ text: string; expected: IntentLabel; predicted: IntentLabel }> = [];
  for (const row of rows) {
    const predicted = classifyIntent(row, thresholds);
    confusion[row.label][predicted] += 1;
    if (predicted !== row.label) misses.push({ text: row.text, expected: row.label, predicted });
  }
  const perLabel: Record<IntentLabel, LabelMetrics> = {
    buy: labelMetrics(confusion, 'buy'),
    churn: labelMetrics(confusion, 'churn'),
    neutral: labelMetrics(confusion, 'neutral')
  };
  const macroF1 = round(INTENT_LABELS.reduce((sum, label) => sum + perLabel[label].f1, 0) / INTENT_LABELS.length);
  return { confusion, perLabel, macroF1, misses };
}

export function evaluateDialect(rows: readonly LabeledUtterance[], thresholds: IntentThresholds): DialectReport {
  return evaluateScored(scoreRows(rows), thresholds);
}

export interface CalibrationResult {
  readonly thresholds: IntentThresholds;
  readonly worstMacroF1: number;
  readonly meanMacroF1: number;
}

/**
 * Picks the thresholds that give the best worst-dialect macro F1, so no
 * dialect is traded away for another; ties go to the best mean, then to the
 * lower thresholds.
 */
export function calibrate(datasets: Readonly<Record<string, readonly LabeledUtterance[]>>): CalibrationResult {
  const sets = Object.values(datasets);
  if (sets.length === 0 || sets.some((rows) => rows.length === 0)) throw new Error('no fixtures to calibrate on');
  const scored = sets.map(scoreRows);
  let best: CalibrationResult | undefined;
  for (const buy of GRID) {
    for (const churn of GRID) {
      const thresholds = { buy: buy / 100, churn: churn / 100 };
      const scores = scored.map((rows) => evaluateScored(rows, thresholds).macroF1);
      const worstMacroF1 = Math.min(...scores);
      const meanMacroF1 = round(scores.reduce((sum, value) => sum + value, 0) / scores.length);
      if (
        !best ||
        worstMacroF1 > best.worstMacroF1 ||
        (worstMacroF1 === best.worstMacroF1 && meanMacroF1 > best.meanMacroF1)
      ) {
        best = { thresholds, worstMacroF1, meanMacroF1 };
      }
    }
  }
  if (!best) throw new Error('no fixtures to calibrate on');
  return best;
}

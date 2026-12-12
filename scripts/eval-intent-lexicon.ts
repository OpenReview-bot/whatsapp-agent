#!/usr/bin/env bun
/**
 * Scores tests/fixtures/intent-dialect/*.jsonl with the dialect phrase packs
 * and prints a confusion matrix, per-label precision and recall, and macro F1
 * for each dialect.
 *
 *   bun run eval:intent-lexicon           report only
 *   bun run eval:intent-lexicon --write   also store the calibrated thresholds
 *   bun run eval:intent-lexicon --check   fail when the stored thresholds are
 *                                         not the calibrated ones, or a dialect
 *                                         falls under its macro F1 floor
 *   --misses                              also list every wrong prediction
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTENT_THRESHOLDS, type IntentLabel } from '../src/sales/lexicon';
import { computePredictiveScore, type PredictiveClassification } from '../src/sales/predictive-scorer';
import {
  DASHBOARD_AGREEMENT_FLOOR,
  GRID_MAX,
  GRID_MIN,
  HOLDOUT_MACRO_F1_FLOOR,
  INTENT_LABELS,
  MACRO_F1_FLOOR,
  calibrate,
  evaluateDialect,
  parseFixture,
  type DialectReport,
  type LabeledUtterance
} from '../src/sales/lexicon/calibration';

const ROOT = join(import.meta.dir, '..');
const FIXTURE_DIR = join(ROOT, 'tests', 'fixtures', 'intent-dialect');
/** Written after the packs were frozen; reported, never used to tune packs or thresholds. */
const HOLDOUT_DIR = join(FIXTURE_DIR, 'holdout');
const THRESHOLDS_FILE = join(ROOT, 'src', 'sales', 'lexicon', 'thresholds.ts');
function loadFixtures(dir: string): Record<string, LabeledUtterance[]> {
  const datasets: Record<string, LabeledUtterance[]> = {};
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.jsonl')).toSorted()) {
    datasets[file.replace(/\.jsonl$/, '')] = parseFixture(readFileSync(join(dir, file), 'utf8'), file);
  }
  return datasets;
}

function pad(value: string | number, width: number): string {
  return String(value).padStart(width);
}

function thresholdsSource(buy: number, churn: number): string {
  return [
    '// Written by `bun run eval:intent-lexicon --write`. Do not edit by hand.',
    "import type { IntentThresholds } from './types';",
    '',
    `export const INTENT_THRESHOLDS: IntentThresholds = { buy: ${buy}, churn: ${churn} };`,
    ''
  ].join('\n');
}

function printReport(dialect: string, report: DialectReport, showMisses: boolean): void {
  const total = INTENT_LABELS.reduce(
    (sum, expected) => sum + INTENT_LABELS.reduce((inner, predicted) => inner + report.confusion[expected][predicted], 0),
    0
  );
  console.log(`${dialect} (${total} utterances) macro F1 ${report.macroF1}`);
  console.log(`  expected \\ predicted ${INTENT_LABELS.map((label) => pad(label, 8)).join('')}`);
  for (const expected of INTENT_LABELS) {
    console.log(`  ${expected.padEnd(19)} ${INTENT_LABELS.map((predicted) => pad(report.confusion[expected][predicted], 8)).join('')}`);
  }
  for (const label of INTENT_LABELS) {
    const metrics = report.perLabel[label];
    console.log(`  ${label.padEnd(8)} precision ${metrics.precision}  recall ${metrics.recall}  f1 ${metrics.f1}`);
  }
  if (showMisses) {
    for (const miss of report.misses) console.log(`    miss: [${miss.expected} -> ${miss.predicted}] ${miss.text}`);
  }
  console.log('');
}

const CLASSIFICATION_LABEL: Readonly<Record<PredictiveClassification, IntentLabel>> = {
  hot_lead: 'buy',
  warm: 'buy',
  churn_risk: 'churn',
  neutral: 'neutral'
};

/**
 * What the dashboard would show for a chat whose only customer message is the
 * fixture, an hour old: the scorer adds recency and its own chat cutoffs
 * (0.65 and 0.4) on top of the evidence, so this differs from the message label.
 */
function scorerAgreement(rows: readonly LabeledUtterance[]): number {
  if (rows.length === 0) return 0;
  const now = 1_700_000_000_000;
  let agreed = 0;
  for (const row of rows) {
    const score = computePredictiveScore({
      chat: { id: 'fixture', name: 'fixture', unreadCount: 1, isGroup: false, agentMode: 'copilot', lastTimestamp: now - 3_600_000 },
      messages: [{ id: 'fixture', chatId: 'fixture', sender: 'fixture', text: row.text, timestamp: now - 3_600_000, isFromMe: false, type: 'text' }],
      now
    });
    if (CLASSIFICATION_LABEL[score.classification] === row.label) agreed += 1;
  }
  return Math.round((agreed / rows.length) * 1000) / 1000;
}

function main(): number {
  const mode = process.argv.includes('--write') ? 'write' : process.argv.includes('--check') ? 'check' : 'report';
  const showMisses = process.argv.includes('--misses');
  const datasets = loadFixtures(FIXTURE_DIR);
  const calibrated = calibrate(datasets);
  const thresholds = mode === 'write' ? calibrated.thresholds : INTENT_THRESHOLDS;
  let failed = false;

  console.log(`Intent lexicon on ${Object.keys(datasets).length} dialect fixture sets`);
  console.log(`Thresholds in use: buy ${thresholds.buy}, churn ${thresholds.churn}`);
  console.log(`Calibrated: buy ${calibrated.thresholds.buy}, churn ${calibrated.thresholds.churn} (worst macro F1 ${calibrated.worstMacroF1}, mean ${calibrated.meanMacroF1})`);
  for (const [label, value] of Object.entries(calibrated.thresholds)) {
    if (value === GRID_MIN || value === GRID_MAX) {
      console.log(`Note: the ${label} threshold sits at the edge of the grid (${GRID_MIN} to ${GRID_MAX}); any evidence at all decides.`);
    }
  }
  console.log('');

  for (const [dialect, rows] of Object.entries(datasets)) {
    const report = evaluateDialect(rows, thresholds);
    printReport(dialect, report, showMisses);
    if (report.macroF1 < MACRO_F1_FLOOR) {
      console.error(`${dialect} macro F1 ${report.macroF1} is under the floor ${MACRO_F1_FLOOR}\n`);
      failed = true;
    }
  }

  console.log('Held-out set (written after the packs were frozen; never used to tune them)\n');
  for (const [dialect, rows] of Object.entries(loadFixtures(HOLDOUT_DIR))) {
    const report = evaluateDialect(rows, thresholds);
    printReport(`holdout ${dialect}`, report, showMisses);
    if (report.macroF1 < HOLDOUT_MACRO_F1_FLOOR) {
      console.error(`holdout ${dialect} macro F1 ${report.macroF1} is under the floor ${HOLDOUT_MACRO_F1_FLOOR}\n`);
      failed = true;
    }
  }

  console.log('Dashboard view: share of fixtures where computePredictiveScore lands on the same label');
  for (const [dialect, rows] of Object.entries(datasets)) {
    const agreement = scorerAgreement(rows);
    console.log(`  ${dialect.padEnd(6)} ${agreement}`);
    if (agreement < DASHBOARD_AGREEMENT_FLOOR) {
      console.error(`  ${dialect} agreement ${agreement} is under the floor ${DASHBOARD_AGREEMENT_FLOOR}`);
      failed = true;
    }
  }
  console.log('');

  if (mode === 'write') {
    writeFileSync(THRESHOLDS_FILE, thresholdsSource(calibrated.thresholds.buy, calibrated.thresholds.churn));
    console.log(`Wrote ${THRESHOLDS_FILE}`);
  }
  if (
    mode === 'check' &&
    (INTENT_THRESHOLDS.buy !== calibrated.thresholds.buy || INTENT_THRESHOLDS.churn !== calibrated.thresholds.churn)
  ) {
    console.error('The stored thresholds are not the calibrated ones. Run `bun run eval:intent-lexicon --write`.');
    failed = true;
  }
  return failed && mode !== 'report' ? 1 : 0;
}

if (import.meta.main) process.exit(main());

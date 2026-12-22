import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #297 slice 1b: the calibration panel renders the shadow-mode report from
// GET /api/drafts/calibration. It must never present a calibrated claim below
// the sample minimum: readiness, sample sizes and Wilson bounds travel with
// every number it shows.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { CalibrationReportView, CalibrationPanel } = await vite.ssrLoadModule('/src/components/CalibrationPanel.tsx');

const bucket = (min, max, decided, acceptedAsIs, acceptedEdited, rejected) => ({
  min, max, decided, acceptedAsIs, acceptedEdited, rejected,
  acceptanceRate: decided > 0 ? acceptedAsIs / decided : null,
  wilsonLowerBound: decided > 0 ? 0.42 : 0,
});
const emptyBuckets = () => [
  bucket(0, 0.5, 0, 0, 0, 0), bucket(0.5, 0.6, 0, 0, 0, 0), bucket(0.6, 0.7, 0, 0, 0, 0),
  bucket(0.7, 0.75, 0, 0, 0, 0), bucket(0.75, 0.8, 0, 0, 0, 0), bucket(0.8, 0.85, 0, 0, 0, 0),
  bucket(0.85, 0.9, 0, 0, 0, 0), bucket(0.9, 0.95, 0, 0, 0, 0), bucket(0.95, 1, 0, 0, 0, 0),
];

const readyReport = {
  generatedAt: 1_700_000_000_000, brandId: 'default', since: 0, until: 1_700_000_000_000,
  threshold: 0.75, minSample: 50,
  totals: {
    decisions: 140, drafted: 90, autoSent: 50, decided: 80, pending: 10, superseded: 0,
    acceptedAsIs: 60, acceptedEdited: 12, rejected: 8, expired: 0, toolDrafts: 3,
    deterministic: 2, customerOutcomesRecorded: 40, customerReplied: 25,
  },
  coverage: 50 / 140,
  acceptanceRate: 0.75,
  estimatedErrorAtThreshold: { decided: 55, errors: 6, rate: 6 / 55 },
  buckets: [
    bucket(0, 0.5, 5, 1, 2, 2), bucket(0.5, 0.6, 0, 0, 0, 0), bucket(0.6, 0.7, 10, 4, 3, 3),
    bucket(0.7, 0.75, 10, 6, 2, 2), bucket(0.75, 0.8, 15, 11, 3, 1), bucket(0.8, 0.85, 15, 12, 2, 1),
    bucket(0.85, 0.9, 10, 9, 1, 0), bucket(0.9, 0.95, 10, 9, 0, 1), bucket(0.95, 1, 5, 5, 0, 0),
  ],
  intents: [{
    intent: 'faq', decisions: 100, drafted: 60, autoSent: 40, coverage: 0.4, decided: 60,
    acceptedAsIs: 48, acceptedEdited: 8, rejected: 4, expired: 0, pending: 0,
    acceptanceRate: 0.8, wilsonLowerBound: 0.68,
    estimatedErrorAtThreshold: { decided: 40, errors: 3, rate: 0.075 },
    calibrationReady: true, customerReplyRate: 0.6,
    buckets: [bucket(0.75, 0.8, 20, 16, 3, 1)],
  }, {
    intent: 'complaint', decisions: 40, drafted: 30, autoSent: 10, coverage: 0.25, decided: 20,
    acceptedAsIs: 12, acceptedEdited: 4, rejected: 4, expired: 0, pending: 10,
    acceptanceRate: 0.6, wilsonLowerBound: 0.39,
    estimatedErrorAtThreshold: { decided: 15, errors: 3, rate: 0.2 },
    calibrationReady: false, customerReplyRate: null,
    buckets: [],
  }],
};

const emptyReport = {
  ...readyReport,
  totals: {
    decisions: 0, drafted: 0, autoSent: 0, decided: 0, pending: 0, superseded: 0,
    acceptedAsIs: 0, acceptedEdited: 0, rejected: 0, expired: 0, toolDrafts: 0,
    deterministic: 0, customerOutcomesRecorded: 0, customerReplied: 0,
  },
  coverage: null, acceptanceRate: null,
  estimatedErrorAtThreshold: { decided: 0, errors: 0, rate: null },
  buckets: emptyBuckets(), intents: [],
};

const render = (language, element) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, element));
const view = (props) => React.createElement(CalibrationReportView, {
  report: readyReport, threshold: 0.75, onThresholdChange: () => {}, selectedIntent: '', onIntentChange: () => {}, ...props,
});

void test('the panel shows coverage, threshold error and readiness with sample sizes', () => {
  const html = render('en', view());
  assert.match(html, /Draft calibration/);
  assert.match(html, /shadow/i);
  assert.match(html, /36%/); // coverage 50/140
  assert.match(html, /11%/); // estimated error 6/55
  assert.match(html, /55/); // decided at threshold
  assert.match(html, /faq/);
  assert.match(html, /complaint/);
  assert.match(html, /Ready ·/);
  assert.match(html, /Not ready/);
});

void test('buckets render as a table with acceptance and Wilson lower bound', () => {
  const html = render('en', view());
  assert.match(html, /<table/);
  assert.match(html, /0\.75–0\.80/);
  assert.match(html, /73%/); // 11/15 acceptance
  assert.match(html, /Wilson/);
  assert.match(html, /42%/); // wilson lower bound of fixture buckets
});

void test('an intent selection swaps the bucket table to that intent', () => {
  const html = render('en', view({ selectedIntent: 'faq' }));
  assert.match(html, /80%/); // 16/20 in faq bucket
  assert.doesNotMatch(html, /0\.60–0\.70/);
});

void test('below the sample minimum the error estimate is flagged preliminary', () => {
  const scarce = {
    ...readyReport,
    estimatedErrorAtThreshold: { decided: 15, errors: 3, rate: 0.2 },
    intents: readyReport.intents.map((i) => ({ ...i, calibrationReady: false })),
  };
  const html = render('en', view({ report: scarce }));
  assert.match(html, /preliminary/i);
  assert.doesNotMatch(html, /Ready ·/);
});

void test('an empty report shows the honest empty state, not zeroes dressed as rates', () => {
  const html = render('en', view({ report: emptyReport }));
  assert.match(html, /No draft outcomes recorded yet/);
  assert.doesNotMatch(html, /<table/);
});

void test('the panel reads in Arabic too', () => {
  const html = render('ar', view());
  assert.match(html, /معايرة المسودات/);
  assert.match(html, /جاهز/);
});

void test('the container shows a loading state before data arrives', () => {
  const html = render('en', React.createElement(CalibrationPanel));
  assert.match(html, /Loading calibration/);
});

void test('the client requests the calibration report with the chosen threshold', async () => {
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(typeof url === 'string' ? url : url.href);
    return Response.json(readyReport);
  };
  try {
    const report = await api.getDraftCalibration(0.8);
    assert.equal(report.threshold, 0.75);
    assert.equal(calls.at(-1), '/api/drafts/calibration?threshold=0.8');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

void test('the client rejects a malformed calibration response', async () => {
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ totals: { decisions: 'many' } });
  try {
    await assert.rejects(() => api.getDraftCalibration(0.75), /invalid response body/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

// #297 slice 1c: the shadow calibrator section. It shows would-be thresholds
// as evidence under a never-applied badge; insufficient and no-qualifying
// scopes say so instead of inventing a candidate.
const shadowProjection = (threshold, decidedAtOrAbove, errorsAtOrAbove, decided) => ({
  threshold, decidedAtOrAbove, errorsAtOrAbove,
  errorRate: decidedAtOrAbove > 0 ? errorsAtOrAbove / decidedAtOrAbove : null,
  errorUpperBound: decidedAtOrAbove > 0 ? 0.05 : 1,
  coverage: decided > 0 ? decidedAtOrAbove / decided : null,
});
const shadowFrontier = (qualifying) => [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95].map((threshold) => ({
  threshold, sample: threshold <= 0.75 ? 110 : 80, errors: threshold <= 0.75 ? 10 : 0,
  errorRate: threshold <= 0.75 ? 10 / 110 : 0, errorUpperBound: threshold <= 0.75 ? 0.16 : 0.046,
  meetsSample: true, meetsTarget: threshold === qualifying, qualifies: threshold === qualifying,
}));
const shadowScope = (over) => ({
  intent: null, status: 'candidate_found', decided: 110, acceptedAsIs: 100, errors: 10,
  minSample: 50, candidateThreshold: 0.8, direction: 'raise', clampedByRaiseOnlyFloor: false,
  current: shadowProjection(0.75, 110, 10, 110),
  candidate: shadowProjection(0.8, 80, 0, 110),
  deltas: { coverageDelta: 80 / 110 - 1, errorRateDelta: -10 / 110, errorUpperBoundDelta: -0.11 },
  frontier: shadowFrontier(0.8),
  ...over,
});
const shadowReport = {
  generatedAt: 1_700_000_000_000, brandId: 'default', since: 0, until: 1_700_000_000_000,
  mode: 'shadow', applied: false, targetErrorRate: 0.05, currentThreshold: 0.75, minSample: 50,
  global: shadowScope({}),
  intents: [
    shadowScope({ intent: 'faq' }),
    shadowScope({
      intent: 'complaint', status: 'insufficient_data', decided: 20, acceptedAsIs: 16, errors: 4,
      candidateThreshold: null, direction: null, candidate: null, deltas: null,
      current: shadowProjection(0.75, 15, 3, 20),
      frontier: shadowFrontier(null).map((f) => Object.assign(f, { sample: 15, meetsSample: false, meetsTarget: false, qualifies: false })),
    }),
    shadowScope({
      intent: 'refund', status: 'no_qualifying_threshold', decided: 200, acceptedAsIs: 170, errors: 30,
      candidateThreshold: null, direction: null, candidate: null, deltas: null,
      current: shadowProjection(0.75, 200, 30, 200),
    }),
  ],
  candidateIntents: 1,
};
const shadowView = (props) => view({
  shadow: shadowReport, shadowTargetErrorRate: 0.05, onShadowTargetChange: () => {}, ...props,
});

void test('the shadow section shows the candidate against the current threshold under a never-applied badge', () => {
  const html = render('en', shadowView());
  assert.match(html, /Shadow calibrator/);
  assert.match(html, /never applied/i);
  assert.match(html, /Candidate threshold/);
  assert.match(html, /80%/);
  assert.match(html, /75%/);
  assert.match(html, /-27 pp/); // projected coverage delta
  assert.match(html, /-9 pp/); // projected error delta
  assert.match(html, /80 of 110/);
  assert.match(html, /Qualifies/);
  assert.match(html, /Above target/);
});

void test('the shadow section reports insufficient and no-qualifying intents honestly', () => {
  const html = render('en', shadowView());
  assert.match(html, /Insufficient data/);
  assert.match(html, /20\/50/);
  assert.match(html, /No qualifying threshold/);
  const scoped = render('en', shadowView({ selectedIntent: 'complaint' }));
  assert.match(scoped, /Insufficient data — 20 of 50/);
  assert.doesNotMatch(scoped, /Candidate threshold/);
});

void test('a candidate below the current threshold carries the raise-only clamp note', () => {
  const clamped = {
    ...shadowReport,
    global: shadowScope({
      candidateThreshold: 0.5, direction: 'lower', clampedByRaiseOnlyFloor: true,
      candidate: shadowProjection(0.5, 110, 10, 110),
      deltas: { coverageDelta: 0, errorRateDelta: 0, errorUpperBoundDelta: 0 },
    }),
  };
  const html = render('en', shadowView({ shadow: clamped }));
  assert.match(html, /raise-only floor would clamp/i);
});

void test('the shadow section reads in Arabic too', () => {
  const html = render('ar', shadowView());
  assert.match(html, /المُعايِر الظلي/);
  assert.match(html, /لا يُطبَّق أبدًا/);
});

void test('the client requests the shadow report with the chosen target', async () => {
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(typeof url === 'string' ? url : url.href);
    return Response.json(shadowReport);
  };
  try {
    const report = await api.getShadowCalibration(0.1);
    assert.equal(report.applied, false);
    assert.equal(report.global.candidateThreshold, 0.8);
    assert.equal(calls.at(-1), '/api/drafts/calibration/shadow?targetErrorRate=0.1');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

void test('the client rejects a shadow response that claims to be applied', async () => {
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ...shadowReport, applied: true });
  try {
    await assert.rejects(() => api.getShadowCalibration(0.05), /invalid response body/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

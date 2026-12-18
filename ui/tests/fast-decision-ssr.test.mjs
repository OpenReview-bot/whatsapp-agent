import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #456: the fast-decision card shows lifecycle state, concordance evidence and
// promotion blockers, and only offers promotion through an explicit confirm step.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { FastDecisionCard } = await vite.ssrLoadModule('/src/components/FastDecisionPanel.tsx');

const card = {
  id: 'model_route',
  family: 'replace',
  incumbent: 'local_orchestrator',
  observeOnly: false,
  storedState: null,
  effectiveState: 'observing',
  blockers: ['insufficient_observations'],
  checklist: [],
  concordance: {
    d7: { compared: 4, agreed: 3, rate: 0.75 },
    d30: { compared: 4, agreed: 3, rate: 0.75 },
    replay: { compared: 14, agreed: 11, rate: 11 / 14 },
  },
  coverage: { count30d: 1, rate30d: 0.2, byReason: { timeout: 1 } },
  latency: { avgMs: 42, p95Ms: 90 },
  costMicroUsd30d: 120,
  breaker: { state: 'closed', consecutiveFailures: 0 },
  lastObservationAt: 123,
};

const render = (language, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language },
    React.createElement(FastDecisionCard, { card, busy: false, onChangeState: () => {}, ...props })),
);

void test('an observing task shows shadow state, concordance and blockers with a promote action', () => {
  const html = render('en');
  assert.match(html, /Model routing/);
  assert.match(html, /Observing \(shadow\)/);
  assert.match(html, /75%/);
  assert.match(html, /insufficient_observations/);
  assert.match(html, /Promote to deciding/);
  assert.match(html, /Turn off/);
});

void test('a deciding task offers demotion instead of promotion', () => {
  const html = render('en', { card: { ...card, effectiveState: 'deciding', blockers: [] } });
  assert.match(html, /Deciding/);
  assert.match(html, /Back to observing/);
  assert.doesNotMatch(html, /Promote to deciding/);
});

void test('an observe-only task never offers promotion', () => {
  const html = render('en', { card: { ...card, observeOnly: true } });
  assert.doesNotMatch(html, /Promote to deciding/);
});

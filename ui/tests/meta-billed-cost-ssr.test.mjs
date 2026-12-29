import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { MetaBilledCostView } = await vite.ssrLoadModule('/src/components/MetaBilledCostPanel.tsx');
const { responseContracts } = await vite.ssrLoadModule('/src/api/response-contracts.ts');

const render = (props, language = 'en') =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(MetaBilledCostView, props)));

const baseReport = {
  available: true,
  range: { startSec: 1790000000, endSec: 1792592000 },
  granularity: { requested: 'DAILY', pricing: 'DAILY', messaging: 'DAY', template: 'DAILY', adjusted: false },
  currency: { code: 'EUR', source: 'meta', cached: true, fallback: false },
  pricing: {
    state: 'ok',
    cached: true,
    fetchedAtMs: 1792592000000,
    expiresAtMs: 1792595600000,
    granularity: 'DAILY',
    totalCost: 16.75,
    totalVolume: 160,
    byCategory: [
      { category: 'MARKETING', volume: 120, cost: 15.25 },
      { category: 'UTILITY', volume: 40, cost: 1.5 },
    ],
    byCountry: [
      { country: 'EG', volume: 140, cost: 12 },
      { country: 'SA', volume: 20, cost: 4.75 },
    ],
  },
  templates: {
    state: 'ok',
    cached: false,
    fetchedAtMs: 1792592000000,
    expiresAtMs: 1792595600000,
    granularity: 'DAILY',
    clamped: true,
    lookbackDays: 90,
    requestedStartSec: 1780000000,
    effectiveStartSec: 1784816000,
    note: 'Template analytics lookback is limited to 90 days by Meta.',
    totalCost: 16.75,
    items: [{ templateId: 'tpl-welcome', sent: 120, delivered: 110, read: 80, cost: 16.75 }],
  },
  messaging: {
    state: 'ok',
    cached: true,
    fetchedAtMs: 1792592000000,
    expiresAtMs: 1792595600000,
    granularity: 'DAY',
    sent: 170,
    delivered: 158,
  },
};

await test('renders cost by category, country, template and 90-day clamp note (#904)', () => {
  const markup = render({ report: baseReport, loading: false, loadError: false });
  assert.match(markup, /EUR/);
  assert.match(markup, /MARKETING/);
  assert.match(markup, /EG/);
  assert.match(markup, /tpl-welcome/);
  assert.match(markup, /90 days/);
});

await test('warns when billing currency fell back and was not cached (#904)', () => {
  const markup = render({
    report: {
      ...baseReport,
      currency: { code: 'USD', source: 'fallback', cached: false, fallback: true, summary: 'Currency lookup failed.' },
    },
    loading: false,
    loadError: false,
  });
  assert.match(markup, /not cached/i);
});

await test('shows honest unavailable state without silent zero when Meta fails (#904)', () => {
  const markup = render({
    report: {
      ...baseReport,
      pricing: { state: 'unavailable', summary: 'Meta returned HTTP 503.', classification: 'retryable', fbtraceId: 'trace-9' },
      templates: { state: 'unavailable', summary: 'Outside 90-day window.', reason: 'outside_lookback_window', clamped: true, lookbackDays: 90 },
      messaging: { state: 'unavailable', summary: 'Meta returned HTTP 503.', classification: 'retryable' },
    },
    loading: false,
    loadError: false,
  });
  assert.match(markup, /Unavailable/i);
  assert.match(markup, /trace-9/);
  assert.doesNotMatch(markup, /0\.00/);
});

await test('shows Meta-Cloud-only notice when disabled on Baileys (#904)', () => {
  const markup = render({
    report: { available: false, reason: 'requires_meta_cloud', summary: 'Meta billed analytics require Meta Cloud API.' },
    loading: false,
    loadError: false,
  }, 'ar');
  assert.match(markup, /ميتا كلاود/);
});

await test('response contract validates ok and unavailable shapes and rejects malformed data (#904)', () => {
  assert.equal(responseContracts.metaBilledAnalytics(baseReport), true);
  assert.equal(responseContracts.metaBilledAnalytics({ available: false, reason: 'requires_meta_cloud', summary: 'off' }), true);
  assert.equal(responseContracts.metaBilledAnalytics({ available: true, pricing: { state: 'guessed' } }), false);
});

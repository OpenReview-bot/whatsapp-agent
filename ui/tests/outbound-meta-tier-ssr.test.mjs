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
const { MetaTierRows } = await vite.ssrLoadModule('/src/components/OutboundHealthPanel.tsx');
const { responseContracts } = await vite.ssrLoadModule('/src/api/response-contracts.ts');

const render = (tier, language = 'en') =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(MetaTierRows, { tier })));

await test('Meta tier rows show the tier, the chats started and what remains (#719)', () => {
  const markup = render({ state: 'reported', limitPerDay: 1000, unlimited: false, initiatedChatsDay: 850, remainingDay: 150, nearLimit: true });
  assert.match(markup, /Meta tier: customers per 24 hours/);
  assert.match(markup, />1000</);
  assert.match(markup, />850</);
  assert.match(markup, />150</);
  assert.match(markup, /close to its Meta daily tier/);
});

await test('an unread tier says unavailable and shows no remaining count (#719)', () => {
  const markup = render({ state: 'unavailable', limitPerDay: null, unlimited: false, initiatedChatsDay: 3, remainingDay: null, nearLimit: false }, 'ar');
  assert.match(markup, /مش متاح دلوقتي/);
  assert.doesNotMatch(markup, /المتبقي حسب السجل المحلي/);
});

await test('the outbound health contract accepts the Meta tier view and rejects a malformed one (#719)', () => {
  const base = {
    accountKey: 'meta:1', enabled: false, metaTierManagedExternally: true, paused: false, accountAgeDays: 0, warmupDay: 1,
    warmupFraction: 1, effectivePerMinute: 30, effectivePerHour: 300, effectivePerDay: 1000, usedMinute: 0, usedHour: 0,
    usedDay: 0, repliesDay: 0, remainingMinute: 30, remainingHour: 300, remainingDay: 1000, heldCount: 0,
  };
  const tier = { state: 'reported', limitPerDay: 250, unlimited: false, initiatedChatsDay: 1, remainingDay: 249, nearLimit: false };
  assert.equal(responseContracts.outboundHealth({ outbound: { ...base, metaTier: tier } }), true);
  assert.equal(responseContracts.outboundHealth({ outbound: { ...base, metaTier: { ...tier, state: 'guessed' } } }), false);
});

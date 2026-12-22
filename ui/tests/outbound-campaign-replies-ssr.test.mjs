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
const { CampaignReplyRates } = await vite.ssrLoadModule('/src/components/OutboundHealthPanel.tsx');
const { responseContracts } = await vite.ssrLoadModule('/src/api/response-contracts.ts');

const rates = [
  { campaignId: 'c1', name: 'Winter offer', initiatedChats: 40, repliedChats: 2 },
  { campaignId: 'c2', name: 'Order follow-up', initiatedChats: 10, repliedChats: 6 },
];
const render = (props, language = 'en') =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(CampaignReplyRates, props)));

await test('campaign reply rates name each campaign with its replies and share (#719)', () => {
  const markup = render({ rates, lowReplyPause: false });
  assert.match(markup, /Reply rate per campaign/);
  assert.match(markup, /Winter offer/);
  assert.match(markup, /2 \/ 40 \(5%\)/);
  assert.match(markup, /6 \/ 10 \(60%\)/);
});

await test('a low-reply pause points at the campaigns behind it (#719)', () => {
  assert.match(render({ rates, lowReplyPause: true }), /Paused for low replies/);
  assert.match(render({ rates, lowReplyPause: true }, 'ar'), /الإيقاف بسبب قلة الردود/);
});

await test('the outbound health contract accepts campaign reply rates (#719)', () => {
  const base = {
    accountKey: 'baileys:default', enabled: true, metaTierManagedExternally: false, paused: false, accountAgeDays: 3, warmupDay: 3,
    warmupFraction: 0.3, effectivePerMinute: 9, effectivePerHour: 90, effectivePerDay: 300, usedMinute: 0, usedHour: 0,
    usedDay: 0, repliesDay: 0, remainingMinute: 9, remainingHour: 90, remainingDay: 300, heldCount: 0,
  };
  assert.equal(responseContracts.outboundHealth({ outbound: { ...base, campaignReplyRates: rates } }), true);
  assert.equal(responseContracts.outboundHealth({ outbound: { ...base, campaignReplyRates: [{ campaignId: 'c1' }] } }), false);
});

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

/** docs/salla/04 §3: the Salla merchant cockpit reads right to left, isolates numbers and names no internals. */
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });
const { MerchantShell } = await vite.ssrLoadModule('/src/merchant/MerchantApp.tsx');
const { OverviewTab } = await vite.ssrLoadModule('/src/merchant/OverviewTab.tsx');
const { InboxTab } = await vite.ssrLoadModule('/src/merchant/InboxTab.tsx');
const { AutomationsTab } = await vite.ssrLoadModule('/src/merchant/AutomationsTab.tsx');
const { PersonaTab } = await vite.ssrLoadModule('/src/merchant/PersonaTab.tsx');
const { merchantApi } = await vite.ssrLoadModule('/src/merchant/api.ts');
const { MERCHANT_STRINGS } = await vite.ssrLoadModule('/src/merchant/strings.ts');

const ar = MERCHANT_STRINGS.ar;
const overview = (exhausted = false) => ({
  store: { name: 'متجر العود', domain: 'https://oud.example', currency: 'SAR' },
  plan: { tier: 'growth', label: 'النمو', monthlyChats: 1500, features: { autopilot: true, codConfirmation: true, cartRecovery: true, voiceReplies: true } },
  subscriptionStatus: 'active',
  onboarding: {
    catalog: { state: 'ready', lastSyncedAtMs: 1, skuCount: 128, refreshAvailableAtMs: null },
    whatsapp: { ready: true, templates: [{ name: 'salla_cod_confirm_ar', status: 'APPROVED' }] },
    replyMode: 'copilot',
  },
  quota: { limitMicroUsd: 10_000_000, spentMicroUsd: 1_800_000, remainingPercent: 82, exhausted, resetsAtMs: 2 },
  quotaExhausted: exhausted,
});
const stats = { windowDays: 30, currency: 'SAR', recoveredCartsCount: 7, recoveredRevenueCents: 315_000, codConfirmed: 12, codCancelled: 2 };
const noop = () => {};
const shell = (locale, exhausted, child = null) => renderToStaticMarkup(React.createElement(MerchantShell, {
  t: MERCHANT_STRINGS[locale], locale, overview: overview(exhausted), tab: 'overview', onTab: noop, onLocale: noop, onLogout: noop,
}, child));
const overviewTab = () => renderToStaticMarkup(React.createElement(OverviewTab, {
  t: ar, overview: overview(), stats, notice: null, onRefreshCatalog: noop, onConnectWhatsapp: noop, onCreateTemplates: noop, onReplyMode: noop,
}));
const JARGON = /MCP|Autopilot Ledger|BrandBrain|LLM|Fallback|Copilot|token/i;

await test('the cockpit is Arabic and right to left by default, with an English left-to-right view', () => {
  const markup = shell('ar', false);
  assert.match(markup, /dir="rtl"/);
  assert.match(markup, /نظرة عامة والربط/);
  assert.match(markup, /المحادثات والمسودات/);
  assert.match(markup, /الأتمتة والسلات المتروكة/);
  assert.match(markup, /شخصية المساعد والسياسات/);
  assert.match(shell('en', false), /dir="ltr"/);
});

await test('an exhausted plan shows the upgrade banner and a live plan does not', () => {
  assert.match(shell('ar', true), /role="alert"[^>]*>استهلكت باقة الذكاء الاصطناعي/);
  assert.doesNotMatch(shell('ar', false), /role="alert"/);
});

await test('prices, counts and percentages read left to right with tabular digits', () => {
  const markup = overviewTab();
  for (const value of ['3150.00 SAR', '128', '82%', '12']) {
    assert.match(markup, new RegExp(`<span dir="ltr" class="merchant-num tabular-nums">${value.replace('.', '\\.')}</span>`));
  }
});

await test('no tab names an internal system', () => {
  const inbox = renderToStaticMarkup(React.createElement(InboxTab, {
    t: ar, locale: 'ar', onFilter: noop, onSelectDraft: noop,
    inbox: { filter: 'drafts', drafts: [{ id: 'd1', chatId: '966551112222@s.whatsapp.net', customerPhone: '+966551112222', customerMessage: 'بكم العود؟', proposedReply: 'سعره 289 ريال', createdAtMs: 1 }], chats: [] },
    detail: { draft: { id: 'd1', chatId: 'x', customerPhone: '+966551112222', customerMessage: 'بكم العود؟', proposedReply: 'سعره 289 ريال', createdAtMs: 1 }, orders: [{ referenceId: '100234', state: 'awaiting_reply', totalCents: 28_900, currency: 'SAR', cod: true }], cart: null },
  }));
  assert.match(inbox, /<span dir="ltr" class="merchant-num tabular-nums">\+966551112222<\/span>/);
  assert.match(inbox, /دفع عند الاستلام/);
  const automations = renderToStaticMarkup(React.createElement(AutomationsTab, {
    t: ar, onSave: noop,
    automations: { settings: { cartRecoveryEnabled: false, cartDelayMinutes: 45, cartMinTotalCents: 5_000, codConfirmationEnabled: true }, allowed: { cartRecovery: false, codConfirmation: true } },
  }));
  assert.match(automations, /متاح في باقة أعلى/);
  const persona = renderToStaticMarkup(React.createElement(PersonaTab, {
    t: ar, status: null, onSave: noop,
    persona: { profile: { replyMode: 'copilot', dialect: 'saudi', voiceReplies: false, policies: { returns: '', shipping: '', branches: '' }, lastManualSyncMs: null }, allowed: { autopilot: true, voiceReplies: false } },
  }));
  assert.match(persona, /لهجة سعودية ترحيبية/);
  for (const markup of [shell('ar', true), overviewTab(), inbox, automations, persona]) assert.doesNotMatch(markup, JARGON);
});

await test('the merchant pages carry no IBM Plex font', () => {
  const dir = join(root, 'src', 'merchant');
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, name), 'utf8'), /plex/i, name);
  assert.doesNotMatch(readFileSync(join(root, 'merchant.html'), 'utf8'), /plex/i);
});

await test('the client calls only the merchant API, same origin, and never names a store, brand or account', async () => {
  const original = globalThis.fetch;
  const requests = [];
  try {
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return Response.json({ settings: {}, profile: {}, filter: 'human', drafts: [], chats: [] });
    };
    await merchantApi.saveAutomations({ cartRecoveryEnabled: true });
    await merchantApi.savePersona({ dialect: 'gulf' });
    await merchantApi.inbox('human');
    for (const { url, init } of requests) {
      assert.ok(url.startsWith('/api/salla/merchant/'));
      assert.equal(init.credentials, 'same-origin');
      assert.doesNotMatch(`${url} ${init.body ?? ''}`, /merchantId|brandId|accountId|salla_\d/);
    }
    assert.equal(new Headers(requests[0].init.headers).get('content-type'), 'application/json');
    globalThis.fetch = async () => Response.json({ unexpected: true });
    await assert.rejects(merchantApi.overview(), /invalid_response/);
  } finally {
    globalThis.fetch = original;
  }
});

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #463: the attribution panel shows sender health, campaign revenue, the
// ledger with retry actions, and the rules form with its exit-path warnings.
// Click ids never render.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { AttributionPanelView } = await vite.ssrLoadModule('/src/components/AttributionPanel.tsx');

const settings = {
  stageEvents: { value_framing: 'QualifiedLead', closing: 'InitiateCheckout', post_sale: 'Purchase', discovery: 'Lead' },
  windowsDays: { metaClick: 7, metaSend: 7, googleClick: 90, googleSend: 90 },
  sendersEnabled: { meta: true, google: true },
  agentOriginEnabled: false,
};

const render = (language, props = {}) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language },
    React.createElement(AttributionPanelView, {
      report: {
        campaigns: [{
          platform: 'google', campaign: 'winter-sale', conversations: 12,
          qualifiedConversations: 5, wonConversations: 2,
          revenueCents: { EGP: 150000 }, wonWithoutValue: 1,
        }],
        unattributed: { conversations: 3, wonConversations: 1 },
        zeroQualifiedCampaigns: [],
        conversions: [
          { idempotencyKey: 'google:Purchase:b:c', eventName: 'Purchase', platform: 'google', state: 'dead', attempts: 5, nextAttemptAt: 0, lastError: 'google 400' },
          { idempotencyKey: 'meta:QualifiedLead:b:c', eventName: 'QualifiedLead', platform: 'meta', state: 'suppressed', attempts: 0, nextAttemptAt: 0, suppressionReason: 'opted_out' },
        ],
        suppression: { optedOut: 1, clickExpired: 2, clickAgeUnknown: 0 },
        capture: { pending: 4, bound: 9, expired: 1, boundByPlatform: { google: 6, meta: 3, organic: 0 } },
        health: {
          meta: { pending: 1, sent: 7, dead: 0, suppressed: 1 },
          google: { pending: 2, sent: 3, dead: 1, suppressed: 0, lastError: 'google 400' },
        },
      },
      settingsResponse: {
        settings,
        warnings: ['lead_on_meta_click_refused', 'google_sender_not_configured'],
        configured: { meta: true, google: false },
      },
      draft: settings,
      busy: false,
      originChatId: '',
      originResult: undefined,
      onDraftChange: () => {},
      onSave: () => {},
      onRetry: () => {},
      onOriginChatIdChange: () => {},
      onOriginLookup: () => {},
      onRefresh: () => {},
      ...props,
    })),
);

void test('shows sender health, campaign revenue and the ledger without click ids', () => {
  const html = render('en');
  assert.match(html, /Sender health/);
  assert.match(html, /winter-sale/);
  assert.match(html, /1,500 EGP/);
  assert.match(html, /Purchase/);
  assert.match(html, /opted_out/);
  assert.doesNotMatch(html, /gclid|ctwa_clid|clickId/);
});

void test('dead conversions offer retry; suppressed ones never do', () => {
  const html = render('en');
  const retries = html.match(/Retry/g) ?? [];
  // One retry for the dead row plus the header refresh label shares the word
  // only in Arabic; in English the refresh button says Refresh.
  assert.equal(retries.length, 1);
});

void test('warnings name the Lead guard and the unconfigured Google sender', () => {
  const html = render('en');
  assert.match(html, /never sent for a Meta click-to-WhatsApp click/);
  assert.match(html, /Google sender is enabled but has no ad-account credentials/);
  assert.match(html, /Opt-out suppression is not a setting/);
});

void test('the rules form carries stage selects, windows and the agent-origin opt-in', () => {
  const html = render('en');
  assert.match(html, /Conversion event for stage post_sale/);
  assert.match(html, /Google click window \(days\)/);
  assert.match(html, /Show conversation origin to the agent/);
  assert.match(html, /Save rules/);
});

void test('renders in Arabic with the same structure', () => {
  const html = render('ar');
  assert.match(html, /صحة المرسلين/);
  assert.match(html, /قواعد الإسناد/);
  assert.match(html, /winter-sale/);
});

void test('an origin lookup result shows platform and campaign only', () => {
  const html = render('en', {
    originChatId: '201012345678@s.whatsapp.net',
    originResult: { platform: 'google', source: 'google', medium: 'cpc', campaign: 'winter-sale' },
  });
  assert.match(html, /Contact origin/);
  assert.match(html, /winter-sale/);
  assert.doesNotMatch(html, /g-secret/);
});

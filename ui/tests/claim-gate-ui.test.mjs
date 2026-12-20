import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #320 remainder: the draft card shows every commercial claim with its verdict and what
// backed it — a catalog row, a composed bundle, an official fact with its version, or an
// owner rule — beside the claims that held the reply.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ClaimGateNote } = await vite.ssrLoadModule('/src/components/ClaimGateNote.tsx');
const { RuleTraceNote } = await vite.ssrLoadModule('/src/components/RuleTraceNote.tsx');

const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

const TRACE = {
  claims: ['7500 جنيه', '50 جنيه', 'مجاني', '20%'],
  unverified: ['20%'],
  evidence: [],
  records: [
    { claim: '7500 جنيه', kind: 'amount', value: 7500, currency: 'EGP', verdict: 'verified', source: 'bundle:SKU-BASIC+SKU-GOLD' },
    { claim: '50 جنيه', kind: 'amount', value: 50, currency: 'EGP', verdict: 'verified', source: 'brandbrain:src-delivery@v3' },
    { claim: 'مجاني', kind: 'commitment', verdict: 'verified', source: 'owner-rule:wb-4' },
    { claim: '20%', kind: 'percent', value: 20, verdict: 'unverified' },
  ],
};

await test('claim note renders each verdict with its backing source', () => {
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(ClaimGateNote, { trace: TRACE, tr: (ar, en) => en })
  ));
  const visible = text(html);
  assert.match(visible, /Commercial claims checked in this reply/);
  assert.match(visible, /7500 جنيه/);
  assert.match(visible, /composed bundle: SKU-BASIC\+SKU-GOLD/);
  assert.match(visible, /official fact: src-delivery@v3/);
  assert.match(visible, /owner rule: wb-4/);
  assert.match(visible, /20%/);
  assert.match(visible, /unverified — held for review/);
});

await test('a trace without records falls back to the unverified list', () => {
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(ClaimGateNote, { trace: { claims: ['5000 EGP'], unverified: ['5000 EGP'], evidence: [] }, tr: (ar, en) => en })
  ));
  assert.match(text(html), /Unverified commercial claim/);
  assert.match(text(html), /5000 EGP/);
});

await test('claim note carries the verdict summary beside a sent reply', () => {
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(ClaimGateNote, { trace: TRACE, tr: (ar, en) => en })
  ));
  assert.match(text(html), /3 verified · 1 blocked/);
});

await test('rule trace renders the promises a rule allowed', () => {
  const trace = {
    rulesConsidered: ['wb-4'], rulesInjected: ['wb-4'],
    matches: [{ ruleId: 'wb-4', via: 'always', action: 'التوصيل مجاني داخل القاهرة', commitments: ['free'] }],
    misses: [],
  };
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(RuleTraceNote, { trace, tr: (ar, en) => en })
  ));
  assert.match(text(html), /promise allowed: free/);
});

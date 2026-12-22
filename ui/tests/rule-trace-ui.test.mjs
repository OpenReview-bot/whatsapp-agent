import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #321 remainder: the dashboard shows which rules fired beside a reply and a draft, with the
// matched condition, the injected text, and why the rest stayed out.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ModeratorDrawer } = await vite.ssrLoadModule('/src/components/ModeratorDrawer.tsx');
const { RuleTraceNote } = await vite.ssrLoadModule('/src/components/RuleTraceNote.tsx');

const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

const TRACE = {
  rulesConsidered: ['wb-1', 'wb-2', 'wb-3'],
  rulesInjected: ['wb-1', 'wb-2'],
  matches: [
    { ruleId: 'wb-1', via: 'keyword', detail: 'استرجاع', action: 'الاسترجاع خلال 14 يوم من الاستلام', allowedValues: [{ kind: 'amount', value: 500, currency: 'EGP' }] },
    { ruleId: 'wb-2', via: 'intent', detail: 'financial_transaction', intentSource: 'previous_turn', action: 'لا تطلب تحويلاً قبل تأكيد الطلب' }
  ],
  misses: [{ ruleId: 'wb-3', reason: 'intent_unknown' }],
  intent: 'financial_transaction',
  intentSource: 'previous_turn'
};

await test('trace note renders fired rules with their matched conditions and injected text', () => {
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(RuleTraceNote, { trace: TRACE, tr: (ar, en) => en })
  ));
  const visible = text(html);
  assert.match(visible, /Rules behind this reply/);
  assert.match(visible, /wb-1/);
  assert.match(visible, /keyword: استرجاع/);
  assert.match(visible, /الاسترجاع خلال 14 يوم/);
  assert.match(visible, /500 EGP/);
  assert.match(visible, /intent: financial_transaction \(carried from the previous turn\)/);
  assert.match(visible, /Rules that stayed out \(1\)/);
  assert.match(visible, /intent unknown when the reply was written/);
});

await test('a late-matched rule is marked as found after writing and held', () => {
  const late = { ...TRACE, matches: [{ ruleId: 'wb-9', via: 'intent', detail: 'refund_request', intentSource: 'classified', action: 'راجع سياسة الاسترجاع', late: true }], misses: [] };
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(RuleTraceNote, { trace: late, tr: (ar, en) => en })
  ));
  assert.match(text(html), /found after writing — held for review/);
});

await test('a carried continuous rule shows its remaining turns and the windows still open', () => {
  const continuous = {
    ...TRACE,
    matches: [{ ruleId: 'wb-1', via: 'continuous', carried: true, turnsRemaining: 2, continuousTurns: 3, action: 'لا تذكر مدة الاسترجاع' }],
    misses: [{ ruleId: 'wb-4', reason: 'cap_overflow', detail: 'keyword' }],
    continuousWindows: [{ ruleId: 'wb-1', turnsRemaining: 1, continuousTurns: 3 }]
  };
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(RuleTraceNote, { trace: continuous, tr: (ar, en) => en })
  ));
  const visible = text(html);
  assert.match(visible, /carried from an earlier turn — 2 of 3 turns left/);
  assert.match(visible, /continuous rule/);
  assert.match(visible, /Rules still active in this chat/);
  assert.match(visible, /1 of 3 turns left/);
  assert.match(visible, /matched, but the per-reply rule cap kept it out/);
});

await test('the draft card renders the trace beside the suggested reply', () => {
  const draft = {
    id: 'd1', chatId: '201000000001@s.whatsapp.net', incomingMessageId: 'in1', incomingText: 'عايز استرجاع',
    proposedReply: 'الاسترجاع خلال 14 يوم', reasoning: '', confidence: 0.8, status: 'pending',
    createdAt: Date.now(), ruleTrace: TRACE
  };
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(ModeratorDrawer, {
      view: 'drafts', drafts: [draft], onSelectChat: () => {}, onApproveDraft: async () => {}, onRejectDraft: async () => {}
    })
  ));
  const visible = text(html);
  assert.match(visible, /Rules behind this reply/);
  assert.match(visible, /wb-2/);
});

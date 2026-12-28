import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #946: a pending draft the hold object does not explain still tells the owner which guard
// stopped it. The line is rendered from the server's guard id, in both languages.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { DraftHoldNote } = await vite.ssrLoadModule('/src/components/DraftHoldNote.tsx');

const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const render = (language, explanation) =>
  text(renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(DraftHoldNote, { explanation }))));

await test('#946 the line names the claim gate with the count it could not back', () => {
  const explanation = { guard: 'claim_gate', facts: { unverifiedCount: 2 } };
  assert.match(render('en', explanation), /not backed by a source/);
  assert.match(render('en', explanation), /2 claim\(s\) with no source/);
  assert.match(render('ar', explanation), /مش مدعوم بمصدر/);
});

await test('#946 the line names a tool approval and the tool it wants to run', () => {
  const explanation = { guard: 'tool_approval', facts: { tool: 'crm.update_lead' } };
  const english = render('en', explanation);
  assert.match(english, /needs your approval/);
  assert.match(english, /crm\.update_lead/);
});

await test('#946 the line names low confidence with both numbers', () => {
  const explanation = { guard: 'low_confidence', facts: { confidence: 0.42, minConfidence: 0.75 } };
  assert.match(render('en', explanation), /confidence 42%, threshold 75%/);
  assert.match(render('ar', explanation), /الثقة 42%/);
});

await test('#946 an unknown guard still says it was held, and invents no detail', () => {
  const english = render('en', { guard: 'unknown', facts: {} });
  assert.equal(english, 'Held for review');
  assert.match(render('ar', { guard: 'unknown', facts: {} }), /محتجزة للمراجعة/);
});

await test('#946 every guard has its own line, and none of them is blank', () => {
  const guards = ['autopilot_reply_cap', 'automation_standdown', 'prompt_injection', 'tool_approval', 'planner_preview',
    'claim_gate', 'rule_checks', 'low_confidence', 'rule_denied', 'human_mode', 'approval_required', 'no_matching_rule',
    'model_requested_hold', 'proactive_draft', 'predictive_score', 'acknowledgement_rule', 'sales_held',
    'operator_claim_gate', 'unknown'];
  const seen = new Set();
  for (const guard of guards) {
    const line = render('en', { guard, facts: {} });
    assert.ok(line.length > 0, `${guard} rendered nothing`);
    seen.add(line);
  }
  assert.equal(seen.size, guards.length);
});

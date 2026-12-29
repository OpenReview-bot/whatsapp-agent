import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { TimeRulesPanel } = await vite.ssrLoadModule('/src/components/TimeRulesPanel.tsx');
const { describeAction, describeCondition } = await vite.ssrLoadModule('/src/components/time-rules-labels.ts');
const render = (locale) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: locale }, React.createElement(TimeRulesPanel)));
const en = (_ar, text) => text;
const ar = (text) => text;

await test('#926 the panel says rules only take internal steps, in both languages', () => {
  assert.match(render('en'), /No rule messages a customer/);
  assert.match(render('ar'), /ما فيش قاعدة بتبعت رسالة للعميل/);
});

await test('#926 a rule reads as one plain line for its condition and each action', () => {
  assert.equal(describeCondition({ type: 'deal_stage_age', stage: 'closing', hours: 48 }, en), 'A deal in "Closing" for more than 48 hours');
  assert.equal(describeCondition({ type: 'no_purchase', days: 30 }, en), 'No purchase in 30 days');
  assert.equal(describeAction({ type: 'set_stage', stage: 'vip' }, en), 'Move the contact to "VIP"');
  assert.match(describeCondition({ type: 'no_customer_message', days: 7 }, ar), /7 يوم/);
});

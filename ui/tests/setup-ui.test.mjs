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
const { SetupChecklistPanel } = await vite.ssrLoadModule('/src/components/SetupChecklistPanel.tsx');
const state = {
  showWizard: true, complete: false, checkedAt: 1, retiredModel: { from: 'old-model', to: 'new-model' },
  steps: [
    { id: 'business_profile', status: 'done', reason: 'saved' },
    { id: 'whatsapp', status: 'skipped', reason: 'disconnected' },
    { id: 'ai_provider', status: 'attention', reason: 'no_answer' },
  ],
};
const render = (locale, onClose) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: locale },
  React.createElement(SetupChecklistPanel, { initialState: state, onClose })));

await test('#927 each step shows what its probe found, with the matching action', () => {
  const html = render('en');
  assert.match(html, /Business profile and tone/);
  assert.match(html, /did not answer/);
  assert.match(html, />Bring back</);
  assert.match(html, />Skip for now</);
  assert.match(html, /old-model/);
  assert.doesNotMatch(html, /Close for now/);
});

await test('#927 as the first-run wizard it can be closed, in both languages', () => {
  assert.match(render('en', () => undefined), /Close for now/);
  assert.match(render('ar', () => undefined), /خطوات الإعداد/);
});

await test('each step is one row: state on the row, the title, a state badge and the hint as a paragraph', () => {
  const html = render('en');
  assert.match(html, /<li class="wa-ps-checklist-item is-attention">/);
  assert.match(html, /<strong>AI provider<\/strong><span class="wa-ps-checklist-status">Needs a look<\/span><p>/);
  assert.doesNotMatch(html, /<\/strong> · /);
});

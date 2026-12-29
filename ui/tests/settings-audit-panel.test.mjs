import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { SettingsAuditPanel } = await vite.ssrLoadModule('/src/components/SettingsAuditPanel.tsx');

const sampleEntries = [
  {
    id: 'aud_1',
    createdAt: 1_760_000_000_000,
    actor: 'owner',
    resourceType: 'persona',
    resourceId: 'default',
    action: 'update',
    diffs: [{ field: 'tone', from: 'formal', to: 'friendly' }],
    summary: 'Nova',
  },
];

const render = (language, element) =>
  renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, element));

await test('SettingsAuditPanel renders global feed with resource filters and field diffs in EN and AR', () => {
  const en = render('en', React.createElement(SettingsAuditPanel, { initialEntries: sampleEntries }));
  assert.match(en, /Unified audit log/);
  assert.match(en, /Filter by resource/);
  assert.match(en, /tone/);
  assert.match(en, /formal/);
  assert.match(en, /friendly/);
  assert.match(en, /Nova/);

  const ar = render('ar', React.createElement(SettingsAuditPanel, { initialEntries: sampleEntries }));
  assert.match(ar, /سجل التعديلات الموحّد/);
  assert.match(ar, /تصفية حسب النوع/);
});

await test('SettingsAuditPanel compact mode renders per-resource activity without global filters', () => {
  const html = render('en', React.createElement(SettingsAuditPanel, {
    resourceType: 'persona',
    resourceId: 'default',
    compact: true,
    initialEntries: sampleEntries,
  }));
  assert.match(html, /Activity history/);
  assert.doesNotMatch(html, /Filter by resource/);
  assert.match(html, /tone/);
});

await test('SettingsAuditPanel renders empty state when no entries exist', () => {
  const html = render('en', React.createElement(SettingsAuditPanel, { initialEntries: [] }));
  assert.match(html, /No audit entries recorded yet/);
});

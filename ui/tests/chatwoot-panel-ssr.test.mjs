import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatwootPanel } = await vite.ssrLoadModule('/src/components/ChatwootPanel.tsx');
const render = initial => renderToStaticMarkup(createElement(LocaleProvider, { initial }, createElement(ChatwootPanel)));

void test('chatwoot panel exposes settings, test, and sync surfaces with a loading state, never secret values', () => {
  const english = render('en');
  assert.match(english, /Chatwoot bridge/);
  assert.match(english, /Chatwoot base URL/);
  assert.match(english, /Account ID/);
  assert.match(english, /Inbox ID \(API channel\)/);
  assert.match(english, /Save settings/);
  assert.match(english, /Test connection/);
  assert.match(english, /Sync now/);
  assert.match(english, /Loading bridge status/);
  assert.match(english, /\/api\/webhooks\/chatwoot/);
  assert.doesNotMatch(english, /CHATWOOT_API_TOKEN=/);
  const arabic = render('ar');
  assert.match(arabic, /جسر Chatwoot/);
  assert.match(arabic, /حفظ الإعدادات/);
});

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
const { ClientTokensPanel } = await vite.ssrLoadModule('/src/components/ClientTokensPanel.tsx');
const { tokenState } = await vite.ssrLoadModule('/src/api/client-tokens.ts');

const NOW = 1_800_000_000_000;
const base = { accountId: null, createdAt: NOW - 1000, expiresAt: null, revokedAt: null, lastUsedAt: null };
const tokens = [
  { ...base, id: 'ct_live', label: 'Sales phone', prefix: 'wa_client_AbCdEfGh', scopes: ['read', 'drafts'] },
  { ...base, id: 'ct_old', label: 'Old laptop', prefix: 'wa_client_ZyXwVuTs', scopes: ['admin'], revokedAt: NOW - 10 },
  { ...base, id: 'ct_temp', label: 'Trial script', prefix: 'wa_client_QqQqQqQq', scopes: ['send'], expiresAt: NOW - 1 },
];
const render = (locale, list) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: locale },
  React.createElement(ClientTokensPanel, { initialTokens: list, now: NOW })));

await test('#1112 the panel lists tokens by name and prefix, and offers revoke only on a live one', () => {
  const html = render('en', tokens);
  assert.match(html, /Sales phone/);
  assert.match(html, /wa_client_AbCdEfGh…/);
  assert.match(html, /Read chats, Approve or reject drafts/);
  assert.match(html, /Revoked/);
  assert.match(html, /Expired/);
  assert.match(html, /Not used yet/);
  assert.equal(html.match(/>Revoke</g)?.length, 1);
  assert.doesNotMatch(html, /Copy this token now/);
});

await test('#1112 a new token starts with read only and a 90-day expiry, in both languages', () => {
  const html = render('en', []);
  assert.match(html, /type="checkbox" checked=""[^>]*\/> Read chats/);
  assert.match(html, /<option value="90" selected="">90 days<\/option>/);
  assert.match(render('ar', []), /توكنات لأجهزة وبرامج تانية/);
});

await test('#1112 a token is live until it is revoked or expires', () => {
  assert.equal(tokenState(tokens[0], NOW), 'live');
  assert.equal(tokenState(tokens[1], NOW), 'revoked');
  assert.equal(tokenState(tokens[2], NOW), 'expired');
});

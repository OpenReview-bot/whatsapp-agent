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
const { CatalogOrderTimeline } = await vite.ssrLoadModule('/src/components/CatalogOrderTimeline.tsx');
const render = (provider) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: 'en' }, React.createElement(CatalogOrderTimeline, {
  timeline: { order: { id: 'o1', provider, externalId: 'WA-1', status: 'pending', totalCents: 9000, currency: 'EGP', items: [], parked: false, createdAt: 1, updatedAt: 1 }, entries: [] },
  statusLabel: (status) => status,
  formatTime: () => 'now',
  loadAddress: async () => 'Nasr City',
})));

await test('#945 an order taken in the chat offers its delivery address behind a click', () => {
  assert.match(render('whatsapp'), /Show delivery address/);
  assert.doesNotMatch(render('whatsapp'), /Nasr City/);
});

await test('#945 a store order has no address button', () => {
  assert.doesNotMatch(render('shopify'), /Show delivery address/);
});

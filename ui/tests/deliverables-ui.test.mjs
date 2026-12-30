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
const { DeliverablesPanel } = await vite.ssrLoadModule('/src/components/DeliverablesPanel.tsx');
const base = { chatId: 'c1', includedRounds: 1, changeRounds: 0, clientWaitMs: 0, updatedAt: 1, changes: [], ratingAsked: false, requestOut: false };
const items = [
  { ...base, id: 'd1', title: 'Menu design', status: 'changes_requested', round: 1, changeRounds: 1, changes: [{ changeRound: 1, note: 'darker blue', at: 1 }] },
  { ...base, id: 'd2', title: 'Logo', status: 'approved', round: 1 },
  { ...base, id: 'd3', title: 'Flyer', status: 'awaiting_client', round: 1, awaitingSince: 1, requestOut: true },
];
const render = (locale, shown = items) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: locale },
  React.createElement(DeliverablesPanel, { chatId: 'c1', initialState: { kind: 'loaded', items: shown } })));

await test('#931 each deliverable shows its state, its change notes and only the actions that fit', () => {
  const html = render('en');
  assert.match(html, /Menu design/);
  assert.match(html, /darker blue/);
  assert.match(html, /Changes asked/);
  // Flyer waits on the client, so no other request can go out until it is answered.
  assert.equal((html.match(/Ask for approval/g) ?? []).length, 0);
  assert.equal((html.match(/Ask for a rating/g) ?? []).length, 1);
  assert.equal((html.match(/>Cancel</g) ?? []).length, 2);
});

await test('a request whose draft was dropped can be asked again, and frees the other deliverables', () => {
  const dropped = [items[0], items[1], Object.assign({}, items[2], { requestOut: false })];
  assert.equal((render('en', dropped).match(/Ask for approval/g) ?? []).length, 2);
});

await test('#931 the panel reads in Arabic', () => {
  assert.match(render('ar'), /موافقات العميل/);
  assert.match(render('ar'), /مستني رد العميل/);
});

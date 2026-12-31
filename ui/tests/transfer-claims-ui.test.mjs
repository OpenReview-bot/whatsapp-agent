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
const { TransferClaimsPanel } = await vite.ssrLoadModule('/src/components/TransferClaimsPanel.tsx');
const { parseAmount } = await vite.ssrLoadModule('/src/api/transfer-claims.ts');

const claim = (orderId, status = 'submitted') => ({
  orderId, reference: 'TRX778899', status, submittedAt: 1,
  order: { number: 'WA-1', totalCents: 90_000, currency: 'EGP', status: 'pending' },
});
const render = (locale, claims) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: locale },
  React.createElement(TransferClaimsPanel, { scope: { brandId: 'default' }, initialClaims: claims })));

await test('#1131 each waiting transfer shows its order, total and reference, with confirm off until both are typed', () => {
  const html = render('en', [claim('o1')]);
  assert.match(html, /Transfers waiting for your check/);
  assert.match(html, /WA-1 · 900\.00 EGP/);
  assert.match(html, /<code>TRX778899<\/code>/);
  assert.match(html, /disabled=""[^>]*>Confirm payment</);
  assert.match(html, /Turn down/);
  assert.doesNotMatch(html, /another order/);
});

await test('#1131 a conflict is called out, the copy is in Arabic too, and an empty list renders nothing', () => {
  assert.match(render('en', [claim('o1', 'conflict')]), /sent for another order/);
  assert.match(render('ar', [claim('o1')]), /تحويلات مستنية تأكيدك/);
  assert.equal(render('en', []), '');
});

await test('#1131 the amount is read in minor units and anything else reads as none', () => {
  assert.equal(parseAmount('900'), 90_000);
  assert.equal(parseAmount('900.5'), 90_050);
  assert.equal(parseAmount('900,50'), 90_050);
  assert.equal(parseAmount('nine hundred'), undefined);
  assert.equal(parseAmount('-1'), undefined);
});

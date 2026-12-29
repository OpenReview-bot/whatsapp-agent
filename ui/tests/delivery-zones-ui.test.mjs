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
const { DeliveryZonesPanel } = await vite.ssrLoadModule('/src/components/DeliveryZonesPanel.tsx');
const { parseZoneLines } = await vite.ssrLoadModule('/src/api/delivery-zones.ts');
const render = (language, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(DeliveryZonesPanel, props)));
const scope = { brandId: 'default' };

await test('#969 zones panel lists zones with fee, free-above and time, and says the agent quotes from this table only', () => {
  const html = render('en', { scope, initialZones: [{ id: 'z1', name: 'Nasr City', aliases: ['مدينة نصر'], feeMinor: 5000, currency: 'EGP', freeAboveMinor: 100000, estimatedMinutes: 120, archived: false }] });
  assert.match(html, /Delivery zones/);
  assert.match(html, /Nasr City/);
  assert.match(html, /50\.00 EGP/);
  assert.match(html, /Free above/);
  assert.match(html, /quotes delivery fees from this table only/);
});

await test('#969 zones panel shows an empty table in Arabic', () => {
  const html = render('ar', { scope, initialZones: [] });
  assert.match(html, /مفيش مناطق لسه/);
});

await test('#969 pasted lines become zones in minor units, and a bad line is named', () => {
  assert.deepEqual(parseZoneLines('Nasr City, 50, 1000, 120\nمدينة نصر الجديدة، ٤٥\n\n', 'EGP'), { zones: [
    { name: 'Nasr City', feeMinor: 5000, currency: 'EGP', freeAboveMinor: 100000, estimatedMinutes: 120 },
    { name: 'مدينة نصر الجديدة', feeMinor: 4500, currency: 'EGP' },
  ] });
  assert.deepEqual(parseZoneLines('Maadi, 60\nZamalek', 'EGP'), { badLine: 2 });
  assert.deepEqual(parseZoneLines('Maadi, -5', 'EGP'), { badLine: 1 });
});

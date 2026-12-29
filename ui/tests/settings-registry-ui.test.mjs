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
const { RegistrySettingsGroup } = await vite.ssrLoadModule('/src/components/RegistrySettingsGroup.tsx');
const render = (language, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(RegistrySettingsGroup, props)));

const settings = [
  { key: 'sla.pickupTargetMinutes', group: 'sla', type: 'number', label: { ar: 'أقصى وقت لاستلام المحادثة', en: 'Pickup target' }, default: 15, value: 20, min: 0, max: 129600, integer: true, unit: 'minutes', source: 'business', locked: false, rejected: [], writable: true },
  { key: 'sla.maxEscalations', group: 'sla', type: 'number', label: { ar: 'أقصى عدد تصعيدات', en: 'Most escalations' }, default: 3, value: 2, min: 0, max: 10, integer: true, unit: 'count', source: 'install', locked: true, rejected: [], writable: true },
  { key: 'sla.enabled', group: 'sla', type: 'boolean', label: { ar: 'متابعة مواعيد الرد', en: 'Response-time tracking' }, default: false, value: true, source: 'business', locked: false, rejected: [], writable: true },
  { key: 'other.x', group: 'other', type: 'boolean', label: { ar: 'غير ظاهر', en: 'Not shown' }, default: false, value: false, source: 'default', locked: false, rejected: [], writable: true },
];

await test('#928 a settings group is drawn from registry metadata alone', () => {
  const html = render('en', { group: 'sla', initialSettings: settings });
  assert.match(html, /Pickup target/);
  assert.match(html, /min="0" max="129600"/);
  assert.match(html, /value="20"/);
  assert.match(html, /> min</);
  assert.match(html, /Response-time tracking/);
  assert.doesNotMatch(html, /Not shown/);
});

await test('#928 a value the install locked is shown and disabled, in Arabic', () => {
  const html = render('ar', { group: 'sla', initialSettings: settings });
  assert.match(html, /القيمة دي متحددة من التركيب/);
  assert.match(html, /id="wa-setting-sla-maxEscalations"[^>]*disabled=""/);
});

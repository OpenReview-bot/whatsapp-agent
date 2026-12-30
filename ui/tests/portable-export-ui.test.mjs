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
const { PortableExportPanel } = await vite.ssrLoadModule('/src/components/PortableExportPanel.tsx');
const { snapshotTime } = await vite.ssrLoadModule('/src/api/portable-export.ts');
const render = (locale, initialSnapshots) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: locale },
  React.createElement(PortableExportPanel, { initialSnapshots })));

await test('#929 the panel offers the download, warns that the file holds customer data, and asks for the token to restore', () => {
  const html = render('en', []);
  assert.match(html, /href="[^"]*\/owner\/portable\/export"/);
  assert.match(html, /holds your customers&#x27; data/);
  assert.match(html, /type="password"/);
  assert.doesNotMatch(html, /Recent restores/);
  assert.match(render('ar', []), /من غير جلسة واتساب/);
});

await test('#929 recent restores can be undone', () => {
  const html = render('en', ['rs_1767000000000_00000000-0000-0000-0000-000000000000']);
  assert.match(html, /Recent restores/);
  assert.match(html, />Undo</);
  assert.equal(snapshotTime('rs_1767000000000_x'), 1767000000000);
  assert.equal(snapshotTime('nope'), undefined);
});

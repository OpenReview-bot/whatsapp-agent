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
const { PersonaCatalogLink } = await vite.ssrLoadModule('/src/components/PersonaCatalogLink.tsx');
const render = (language, catalogLink) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(PersonaCatalogLink, { persona: catalogLink === undefined ? {} : { catalogLink }, setField: () => {} }),
));

await test('#970 the catalog link field explains the rule and flags a wrong link', () => {
  const empty = render('en');
  assert.match(empty, /WhatsApp catalog link/);
  assert.match(empty, /Empty means no link/);
  const valid = render('en', 'https://wa.me/c/201000000123');
  assert.match(valid, /aria-invalid="false"/);
  const wrong = render('en', 'https://evil.example/c/201000000123');
  assert.match(wrong, /aria-invalid="true"/);
  assert.match(wrong, /7 to 15 digits/);
  assert.match(render('ar'), /لينك كتالوج واتساب/);
});

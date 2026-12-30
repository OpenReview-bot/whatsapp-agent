import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #1078: a verified claim shows the line of the fact that backed it and where it sits; an
// unverified claim shows neither, and a fact with no recorded location shows no location.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ClaimGateNote } = await vite.ssrLoadModule('/src/components/ClaimGateNote.tsx');

const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const render = (language, trace) =>
  text(renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language },
    React.createElement(ClaimGateNote, { trace, tr: (arabic, english) => (language === 'ar' ? arabic : english) }))));

const cited = {
  claims: ['50 جنيه'], unverified: [], evidence: ['brandbrain src-pricing@v3: 50 EGP'],
  records: [{
    claim: '50 جنيه', kind: 'amount', value: 50, currency: 'EGP', verdict: 'verified',
    source: 'brandbrain:src-pricing@v3', excerpt: 'رسوم التوصيل 50 جنيه داخل القاهرة', location: 'delivery.md#fees',
  }],
};

await test('#1078 a verified claim shows the excerpt and its location', () => {
  const english = render('en', cited);
  assert.match(english, /رسوم التوصيل 50 جنيه داخل القاهرة/);
  assert.match(english, /delivery\.md#fees/);
  assert.match(english, /official fact: src-pricing@v3/);
  assert.match(render('ar', cited), /حقيقة رسمية/);
});

await test('#1078 a fact with no recorded location shows the excerpt alone', () => {
  const trace = { ...cited, records: [{ ...cited.records[0], location: undefined }] };
  const english = render('en', trace);
  assert.match(english, /رسوم التوصيل 50 جنيه داخل القاهرة/);
  assert.doesNotMatch(english, /delivery\.md/);
});

await test('#1078 an unverified claim shows no excerpt and no location', () => {
  const trace = {
    claims: ['99 جنيه'], unverified: ['99 جنيه'], evidence: [],
    records: [{ claim: '99 جنيه', kind: 'amount', value: 99, verdict: 'unverified' }],
  };
  const english = render('en', trace);
  assert.match(english, /unverified/);
  assert.match(english, /99 جنيه/);
  assert.doesNotMatch(english, /delivery\.md/);
});

await test('#1078 a gate with no records still reads as it did before', () => {
  const english = render('en', { claims: [], unverified: ['مجاني'], evidence: [] });
  assert.match(english, /Unverified commercial claim/);
  assert.match(english, /مجاني/);
});

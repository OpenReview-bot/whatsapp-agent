import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #961: group anti-forward guard settings. Flag-only: the card states that
// nothing is deleted, muted, or sent, and the guard is off by default.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { GroupAntiForwardSettings } = await vite.ssrLoadModule('/src/components/GroupAntiForwardSettings.tsx');

const render = (language, config) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language },
    React.createElement(GroupAntiForwardSettings, { config, onChange: () => {} })),
);

void test('the guard card is off by default and states flag-only behavior', () => {
  const html = render('en', { enabled: false, groups: [] });
  assert.match(html, /Group anti-forward guard/);
  assert.match(html, /Nothing is deleted, muted, or sent/);
  assert.doesNotMatch(html, /<input id="wa-ps-anti-forward"[^>]*checked=""/);
  assert.match(html, /Opt in a group/);
  assert.match(html, /No open flags/);
});

void test('an opted-in group shows its mode and exemptions in Arabic too', () => {
  const html = render('ar', {
    enabled: true,
    groups: [{
      groupId: '120363000000000001@g.us', mode: 'sales-guard',
      exemptSenders: ['201000000002'], exemptChannels: ['120363000000000099@newsletter'],
    }],
  });
  assert.match(html, /حارس إعادة التوجيه في المجموعات/);
  assert.match(html, /<input id="wa-ps-anti-forward"[^>]*checked=""/);
  assert.match(html, /value="120363000000000001@g\.us"/);
  assert.match(html, /<option value="sales-guard" selected="">/);
  assert.match(html, /value="201000000002"/);
});

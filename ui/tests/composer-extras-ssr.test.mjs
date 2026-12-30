import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// UI polish: the extra ways to send sit in one row of closed disclosures under the composer, so the
// conversation keeps its height. Live location joins the row and opens by itself only while sharing.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const noop = async () => {};
const render = (language, props = {}) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ChatThread, {
    chat: { id: '201000000000@s.whatsapp.net', name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' },
    messages: [], onSendMessage: noop, onRetrySendIntent: noop, onSendReaction: noop,
    onChangeMode: noop, onChangeGroupPolicy: noop, onBack: () => {}, onOpenInspector: () => {}, ...props,
  }),
));

await test('every extra way to send is a closed disclosure inside one row', () => {
  const html = render('en', { pollEnabled: true, locationContactEnabled: true, liveLocationEnabled: true });
  assert.ok(html.includes('<div class="wa-composer-extras">'), 'the composer extras row renders');
  const extras = html.slice(html.indexOf('<div class="wa-composer-extras">'));
  for (const summary of ['Send WhatsApp Flow (unavailable)', 'Send a poll', 'Send a location or contact card', 'Share live location']) {
    assert.match(extras, new RegExp(`<summary>${summary.replace(/[()]/g, '\\$&')}</summary>`));
  }
  assert.doesNotMatch(extras, /<details[^>]*\sopen/, 'nothing is open before the owner asks');
});

await test('the live-location disclosure is labelled in Arabic too', () => {
  assert.match(render('ar', { liveLocationEnabled: true }), /<details class="wa-live-share-composer"><summary>مشاركة الموقع المباشر<\/summary>/);
});

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #498: the location/contact composer renders only under the owner capability,
// and sent pins/cards render as labeled native cards in both locales.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const noop = async () => {};
const render = (language, chat, locationContactEnabled, messages = []) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ChatThread, {
    chat, locationContactEnabled, messages, onSendMessage: noop, onRetrySendIntent: noop, onSendReaction: noop,
    onChangeMode: noop, onChangeGroupPolicy: noop, onBack: () => {}, onOpenInspector: () => {},
  }),
));

const direct = {
  id: '201000000000@s.whatsapp.net', name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot',
};

await test('does not render the composer without the owner capability', () => {
  assert.doesNotMatch(render('en', direct), /Send a location or contact card/);
  assert.doesNotMatch(render('en', direct, false), /Send a location or contact card/);
});

await test('renders labeled native controls for the Arabic and English authorized composer', () => {
  const english = render('en', direct, true);
  const arabic = render('ar', direct, true);
  assert.match(english, /<summary>Send a location or contact card<\/summary>/);
  assert.match(english, /<label for="([^"]+)">Latitude<\/label><input id="\1"[^>]*inputMode="decimal"/);
  assert.match(english, /<option value="contact">Contact card<\/option>/);
  assert.match(arabic, /<summary>إرسال موقع أو بطاقة تواصل<\/summary>/);
  assert.match(arabic, /<label for="([^"]+)">خط العرض<\/label><input id="\1"/);
});

await test('renders sent location and contact cards with their fields', () => {
  const locationMessage = {
    id: 'loc1', chatId: direct.id, sender: 'me', text: '[Location: Shop — Cairo (30.0444, 31.2357)]',
    isFromMe: true, type: 'location', timestamp: 1700000000000,
    location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
  };
  const contactMessage = {
    id: 'card1', chatId: direct.id, sender: 'me', text: '[Contact: Shop Support · +201001234567]',
    isFromMe: true, type: 'contact', timestamp: 1700000001000,
    contact: { displayName: 'Shop Support', organization: 'Acme', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
  };
  const english = render('en', direct, true, [locationMessage, contactMessage]);
  assert.match(english, /Shop/);
  assert.match(english, /30\.0444, 31\.2357/);
  assert.match(english, /Shop Support/);
  assert.match(english, /\+201001234567/);
});

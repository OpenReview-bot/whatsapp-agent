import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #622: shareable-source settings render the configured list with honest
// empty states, and inbound pins/cards render as labeled bubbles.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ShareableSourcesSettings } = await vite.ssrLoadModule('/src/components/ShareableSourcesSettings.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');

const noop = async () => {};
const locations = [{
  id: 'cairo-main', label: 'Cairo branch', enabled: true,
  location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
}];
const cards = [{
  id: 'support-card', label: 'Support', enabled: true,
  card: { displayName: 'Shop Support', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
}];

const renderSettings = (language, withSources) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ShareableSourcesSettings, {
    locations: withSources ? locations : [],
    cards: withSources ? cards : [],
    onLocationsChange: () => {},
    onCardsChange: () => {},
  }),
));

await test('renders configured sources with toggles in both locales', () => {
  const english = renderSettings('en', true);
  assert.match(english, /Shareable locations &amp; contact cards/);
  assert.match(english, /Cairo branch/);
  assert.match(english, /30\.0444, 31\.2357/);
  assert.match(english, /Shop Support/);
  assert.match(english, /\+201001234567/);
  const arabic = renderSettings('ar', true);
  assert.match(arabic, /المواقع وبطاقات التواصل القابلة للمشاركة/);
});

await test('renders honest empty states and the audit section', () => {
  const english = renderSettings('en', false);
  assert.match(english, /No locations configured yet/);
  assert.match(english, /No cards configured yet/);
  assert.match(english, /Recent share sends/);
  assert.match(english, /No share sends recorded yet/);
});

await test('renders inbound pins and multi-card bubbles with a maps link', () => {
  const chat = {
    id: '201000000000@s.whatsapp.net', name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot',
  };
  const messages = [
    {
      id: 'in-loc', chatId: chat.id, sender: chat.id, text: '[Location: Home — Cairo (30.0444, 31.2357)]',
      isFromMe: false, type: 'location', timestamp: 1700000000000,
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Home', address: 'Cairo' },
    },
    {
      id: 'in-cards', chatId: chat.id, sender: chat.id, text: '[Contact: Ahmed Samy · +201112223334]',
      isFromMe: false, type: 'contact', timestamp: 1700000001000,
      contact: { displayName: 'Ahmed Samy', phones: [{ phone: '+201112223334', waId: '201112223334' }] },
      sharedContacts: [
        { displayName: 'Ahmed Samy', phones: [{ phone: '+201112223334', waId: '201112223334' }] },
        { displayName: 'Mona', phones: [{ phone: '+201009998887', waId: '201009998887' }] },
      ],
    },
  ];
  const html = renderToStaticMarkup(React.createElement(
    LocaleProvider, { initial: 'en' },
    React.createElement(ChatThread, {
      chat, messages, onSendMessage: noop, onRetrySendIntent: noop, onSendReaction: noop,
      onChangeMode: noop, onChangeGroupPolicy: noop, onBack: () => {}, onOpenInspector: () => {},
    }),
  ));
  assert.match(html, /Open in Maps/);
  assert.match(html, /google\.com\/maps\?q=30\.0444,31\.2357/);
  assert.match(html, /Ahmed Samy/);
  assert.match(html, /Mona/);
  assert.match(html, /\+201009998887/);
});

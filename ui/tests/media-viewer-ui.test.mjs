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
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const render = (language, C, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(C, props)));
const noop = () => {};
const noopAsync = async () => {};

const chat = { id: '1@s.whatsapp.net', name: 'Customer', unreadCount: 1, isGroup: false, agentMode: 'autopilot', conversationStatus: 'open' };
const base = {
  chatId: chat.id, sender: chat.id, timestamp: 1_700_000_000_000, isFromMe: false, status: 'delivered',
};
const imageMessage = {
  ...base, id: 'img-1', text: '📷 [صورة]', type: 'image',
  mediaAffordance: {
    available: true, kind: 'image', state: 'available', messageId: 'img-1', chatId: chat.id,
    mimetype: 'image/jpeg', sizeBytes: 204800, hasThumbnail: true,
  },
};
const expiredMessage = {
  ...base, id: 'img-2', text: '📷 [صورة]', type: 'image', timestamp: 1_700_000_060_000,
  mediaAffordance: {
    available: false, kind: 'image', state: 'expired', messageId: 'img-2', chatId: chat.id, mimetype: 'image/jpeg',
  },
};
const documentMessage = {
  ...base, id: 'doc-1', text: '📄 [ملف: invoice.pdf]', type: 'document', timestamp: 1_700_000_120_000,
  mediaAffordance: {
    available: true, kind: 'document', state: 'cached', messageId: 'doc-1', chatId: chat.id,
    mimetype: 'application/pdf', fileName: 'invoice.pdf', sizeBytes: 1024,
  },
};

const threadProps = (messages) => ({
  chat,
  messages,
  onSendMessage: noopAsync,
  onRetrySendIntent: noopAsync,
  onSendReaction: noopAsync,
  onChangeMode: noopAsync,
  onBack: noop,
  onOpenInspector: noop,
});

await test('#579 available media renders a load affordance with thumbnail and size', () => {
  const html = render('ar', ChatThread, threadProps([imageMessage]));
  assert.match(html, /wa-media-load/);
  assert.match(html, /wa-media-thumb/);
  assert.match(html, /200 KB/);
  // Bytes are lazy: no eager image element before the owner asks.
  assert.doesNotMatch(html, /wa-media-image/);
});

await test('#579 expired media says so honestly and offers no load', () => {
  const html = render('ar', ChatThread, threadProps([expiredMessage]));
  assert.match(html, /الوسائط لم تعد متاحة على واتساب/);
  assert.doesNotMatch(html, /wa-media-load/);
});

await test('#579 documents render their file name with a load affordance', () => {
  const html = render('en', ChatThread, threadProps([documentMessage]));
  assert.match(html, /invoice\.pdf/);
  assert.match(html, /wa-media-load/);
});

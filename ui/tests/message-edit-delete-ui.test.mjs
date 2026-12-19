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
const render = (language, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language }, React.createElement(ChatThread, props)),
);
const noop = () => {};
const noopAsync = async () => {};

const chat = { id: '1@s.whatsapp.net', name: 'Customer', unreadCount: 1, isGroup: false, agentMode: 'autopilot', conversationStatus: 'open' };
const base = {
  chat,
  onSendMessage: noopAsync,
  onRetrySendIntent: noopAsync,
  onSendReaction: noopAsync,
  onChangeMode: noopAsync,
  onBack: noop,
  onOpenInspector: noop,
};
const T0 = 1_700_000_000_000;

await test('#495 an edited message shows the corrected text with an edited marker', () => {
  const html = render('en', {
    ...base,
    messages: [{
      id: 'm-1', chatId: chat.id, sender: chat.id, text: 'corrected words',
      timestamp: T0, isFromMe: false, type: 'text', status: 'delivered',
      editedAt: T0 + 1000, editCount: 1,
    }],
  });
  assert.match(html, /corrected words/);
  assert.match(html, /wa-edited-marker/);
  assert.match(html, /edited/);
});

await test('#495 a deleted message renders as a tombstone with no content or actions', () => {
  const html = render('en', {
    ...base,
    messages: [{
      id: 'm-2', chatId: chat.id, sender: chat.id, text: '',
      timestamp: T0, isFromMe: false, type: 'text', status: 'delivered',
      deletedAt: T0 + 1000,
    }],
  });
  assert.match(html, /wa-deleted-message/);
  assert.match(html, /This message was deleted/);
  assert.doesNotMatch(html, /wa-message-actions/);
});

await test('#495 a quote of a deleted message resolves to the marker, not stale text', () => {
  const html = render('en', {
    ...base,
    messages: [
      {
        id: 'm-3', chatId: chat.id, sender: chat.id, text: '',
        timestamp: T0, isFromMe: false, type: 'text', status: 'delivered', deletedAt: T0 + 1000,
      },
      {
        id: 'm-4', chatId: chat.id, sender: chat.id, text: 'about that',
        timestamp: T0 + 2000, isFromMe: false, type: 'text', status: 'delivered',
        replyToId: 'm-3',
        quotedMessage: { id: 'm-3', sender: chat.id, text: 'stale retracted words' },
      },
    ],
  });
  assert.match(html, /Deleted message/);
  assert.doesNotMatch(html, /stale retracted words/);
});

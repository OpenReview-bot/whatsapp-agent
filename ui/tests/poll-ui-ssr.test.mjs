import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #497: native polls render live tallies in the thread and compose in direct
// chats and groups, but only behind the verified owner poll capability.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const noop = async () => {};
const render = (language, chat, pollEnabled, messages = []) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ChatThread, {
    chat, pollEnabled, messages, onSendMessage: noop, onRetrySendIntent: noop, onSendReaction: noop,
    onChangeMode: noop, onChangeGroupPolicy: noop, onBack: () => {}, onOpenInspector: () => {},
  }),
));

const group = {
  id: '120363000000000001@g.us', name: 'Shop team', unreadCount: 0, isGroup: true, agentMode: 'autopilot', groupPolicy: 'mentions_only',
};
const direct = { ...group, id: '201000000000@s.whatsapp.net', isGroup: false };

const openPollMessage = {
  id: 'poll-1', chatId: direct.id, sender: direct.id, text: '📊 Which size?\n1. S\n2. M',
  timestamp: 1_700_000_000_000, isFromMe: true, type: 'poll', nativeMessageId: 'poll-1', status: 'read',
  poll: {
    question: 'Which size?', options: ['S', 'M'], selectableCount: 1, state: 'open',
    tallies: [{ index: 0, name: 'S', votes: 1 }, { index: 1, name: 'M', votes: 2 }],
    totalVoters: 3, createdAt: 1_700_000_000_000,
  },
};

await test('does not render the poll composer without capability or for an opaque ID', () => {
  assert.doesNotMatch(render('en', direct), /Send a poll/);
  assert.doesNotMatch(render('en', { ...direct, id: '201000000000@lid' }, true), /Send a poll/);
});

await test('renders the poll composer for authorized direct chats and groups in both locales', () => {
  assert.match(render('en', direct, true), /<summary>Send a poll<\/summary>/);
  assert.match(render('en', group, true), /<summary>Send a poll<\/summary>/);
  assert.match(render('ar', direct, true), /<summary>إرسال استطلاع<\/summary>/);
});

await test('renders live tallies with percentages and a close action for an own open poll', () => {
  const html = render('en', direct, true, [openPollMessage]);
  assert.match(html, /Which size\?/);
  assert.match(html, /3 voters/);
  assert.match(html, /67%/);
  assert.match(html, /Close poll/);
  assert.doesNotMatch(html, /1\. S/);
});

await test('a deleted poll renders as a tombstone with no tallies or close action', () => {
  const html = render('en', direct, true, [{ ...openPollMessage, text: '', deletedAt: 1_700_000_001_000 }]);
  assert.match(html, /This message was deleted/);
  assert.doesNotMatch(html, /Which size\?/);
  assert.doesNotMatch(html, /Close poll/);
});

await test('offers no close action for inbound or already-closed polls', () => {
  const inbound = render('en', direct, true, [{ ...openPollMessage, isFromMe: false }]);
  assert.doesNotMatch(inbound, /Close poll/);
  const closed = render('en', direct, true, [{
    ...openPollMessage,
    poll: { ...openPollMessage.poll, state: 'closed', closedAt: 1_700_000_100_000 },
  }]);
  assert.match(closed, /Closed/);
  assert.doesNotMatch(closed, /Close poll/);
});

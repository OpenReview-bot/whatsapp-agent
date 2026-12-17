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
const { ChatList } = await vite.ssrLoadModule('/src/components/ChatList.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const render = (language, C, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(C, props)));
const noop = () => {};
const noopAsync = async () => {};

const chats = [
  { id: '1@s.whatsapp.net', name: 'Open One', unreadCount: 1, isGroup: false, agentMode: 'autopilot', conversationStatus: 'open' },
  { id: '2@s.whatsapp.net', name: 'Pending Two', unreadCount: 0, isGroup: false, agentMode: 'copilot', conversationStatus: 'pending', assignee: 'owner' },
  { id: '3@s.whatsapp.net', name: 'Done Three', unreadCount: 0, isGroup: false, agentMode: 'human', conversationStatus: 'resolved' },
];

await test('#419 chat list offers lifecycle filters and status/assignee chips', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, ChatList, { chats, pendingDraftChatIds: [], onSelectChat: noop });
    assert.match(html, language === 'en' ? /Needs attention/ : /محتاجة متابعة/);
    assert.match(html, language === 'en' ? /Resolved/ : /اتقفلت/);
    assert.match(html, /wa-status-pending/);
    assert.match(html, /wa-status-resolved/);
    assert.match(html, /wa-assignee/);
    assert.match(html, language === 'en' ? /Assigned to you/ : /مسندة ليك/);
  }
});

await test('#419 thread header exposes the lifecycle status control next to mode', () => {
  const chat = chats[1];
  for (const language of ['ar', 'en']) {
    const html = render(language, ChatThread, {
      chat,
      messages: [],
      onSendMessage: noopAsync,
      onRetrySendIntent: noopAsync,
      onSendReaction: noopAsync,
      onChangeMode: noopAsync,
      onChangeStatus: noopAsync,
      onChangeAssignee: noopAsync,
      onBack: noop,
      onOpenInspector: noop,
    });
    assert.match(html, /wa-status-trigger is-pending/);
    assert.match(html, language === 'en' ? /Conversation status/ : /حالة المحادثة/);
  }
});

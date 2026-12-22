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
const { MessageSearchPanel } = await vite.ssrLoadModule('/src/components/MessageSearchPanel.tsx');
const render = (language, C, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(C, props)));
const noop = () => {};

const chats = [
  { id: '1@s.whatsapp.net', name: 'Ahmed', unreadCount: 1, isGroup: false, agentMode: 'autopilot', conversationStatus: 'open' },
  { id: '120207@g.us', name: 'Family', unreadCount: 0, isGroup: true, agentMode: 'autopilot', conversationStatus: 'open' },
];

await test('#578 inbox offers a message-search mode beside the chat list', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, ChatList, { chats, pendingDraftChatIds: [], onSelectChat: noop });
    assert.match(html, language === 'en' ? /Message search/ : /بحث الرسائل/);
    assert.match(html, /wa-inbox-modes/);
    // The chat list stays the default mode.
    assert.match(html, /Ahmed/);
  }
});

await test('#578 message search panel renders query, filters, and the idle hint', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, MessageSearchPanel, { chats, onSelectChat: noop });
    assert.match(html, language === 'en' ? /Search all messages/ : /ابحث في كل الرسائل/);
    assert.match(html, language === 'en' ? /All chats/ : /كل المحادثات/);
    assert.match(html, language === 'en' ? /Direction/ : /الاتجاه/);
    assert.match(html, language === 'en' ? /Media only/ : /فيها ميديا بس/);
    assert.match(html, language === 'en' ? /Find any message in any chat/ : /دوّر على أي رسالة/);
    assert.match(html, /type="date"/);
    assert.match(html, /wa-message-search-submit/);
    // Chat options carry the owner's chats for scoping.
    assert.match(html, /Family/);
  }
});

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #501 slice 1: a group chat carries the read-only group card under its
// header; a direct chat never does. SSR renders the loading state (the
// metadata fetch runs in an effect), so these assertions pin the shell.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const { ChatList } = await vite.ssrLoadModule('/src/components/ChatList.tsx');
const noop = async () => {};
const render = (language, chat) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ChatThread, {
    chat, messages: [], onSendMessage: noop, onRetrySendIntent: noop, onSendReaction: noop,
    onChangeMode: noop, onChangeGroupPolicy: noop, onBack: () => {}, onOpenInspector: () => {},
  }),
));

const group = {
  id: '120363000000000001@g.us', name: 'Shop team', unreadCount: 0, isGroup: true, agentMode: 'autopilot', groupPolicy: 'mentions_only',
};

await test('a group chat shows the group card in both languages', () => {
  assert.match(render('en', group), /Group details/);
  assert.match(render('en', group), /Loading group details/);
  assert.match(render('ar', group), /بيانات المجموعة/);
});

await test('a direct chat has no group card', () => {
  assert.doesNotMatch(render('en', { ...group, id: '201000000000@s.whatsapp.net', isGroup: false }), /Group details/);
});

// #501 slice 2: the inbox header carries the create-group entry point.
const renderList = (language) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ChatList, { chats: [], pendingDraftChatIds: [], onSelectChat: () => {} }),
));

await test('the chat list offers group creation in both languages', () => {
  assert.match(renderList('en'), /New group/);
  assert.match(renderList('ar'), /مجموعة جديدة/);
});

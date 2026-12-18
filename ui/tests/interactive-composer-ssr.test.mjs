import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// Interactive prompts are exposed only for a verified owner capability and direct phone chat.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const noop = async () => {};
const render = (language, chat, interactiveEnabled, messages = []) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ChatThread, {
    chat, interactiveEnabled, messages, onSendMessage: noop, onRetrySendIntent: noop, onSendReaction: noop,
    onChangeMode: noop, onChangeGroupPolicy: noop, onBack: () => {}, onOpenInspector: () => {},
  }),
));

const group = {
  id: '120363000000000001@g.us', name: 'Shop team', unreadCount: 0, isGroup: true, agentMode: 'autopilot', groupPolicy: 'mentions_only',
};


const direct = { ...group, id: '201000000000@s.whatsapp.net', isGroup: false };

await test('does not render a composer on missing authorization, group or an opaque ID', () => {
  assert.doesNotMatch(render('en', direct), /Send a prompt with choices/);
  assert.doesNotMatch(render('en', group, true), /Send a prompt with choices/);
  assert.doesNotMatch(render('en', { ...direct, id: '201000000000@lid' }, true), /Send a prompt with choices/);
});

await test('renders labeled native controls for the Arabic and English authorized direct composer', () => {
  const english = render('en', direct, true);
  const arabic = render('ar', direct, true);
  assert.match(english, /<summary>Send a prompt with choices<\/summary>/);
  assert.match(english, /<label for="([^"]+)">Prompt text<\/label><input id="\1"[^>]*dir="auto"/);
  assert.match(english, /<option value="list">List<\/option>/);
  assert.match(arabic, /<summary>إرسال رسالة باختيارات<\/summary>/);
  assert.match(arabic, /<label for="([^"]+)">نص الرسالة<\/label><input id="\1"[^>]*dir="auto"/);
});

await test('only a native receipt distinguishes a selection from plain quoted text without showing internal option IDs', () => {
  const plain = { id: 'message', chatId: direct.id, sender: direct.id, text: 'Blue', isFromMe: false, type: 'text', timestamp: 1700000000000, replyToId: 'prompt' };
  const selected = { ...plain, nativeChoice: { kind: 'button_reply', optionId: 'private-option-id' } };
  assert.doesNotMatch(render('en', direct, true, [plain]), /WhatsApp choice selected/);
  const english = render('en', direct, true, [selected]);
  assert.match(english, /WhatsApp choice selected/);
  assert.match(english, /Blue/);
  assert.doesNotMatch(english, /private-option-id/);
  assert.match(render('ar', direct, true, [selected]), /اختيار من رسالة واتساب/);
});

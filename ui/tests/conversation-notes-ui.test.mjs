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
const { ConversationNotesPanel } = await vite.ssrLoadModule('/src/components/ConversationNotesPanel.tsx');
const render = (language, C, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(C, props)));
const noop = () => {};
const noopAsync = async () => {};

const chat = {
  id: '201000000905@s.whatsapp.net',
  name: 'Alice',
  unreadCount: 0,
  isGroup: false,
  agentMode: 'copilot',
};

const sampleNotes = [
  {
    id: 'n-own',
    chatId: chat.id,
    authorId: 'owner',
    body: 'Called him, waiting on documents',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  },
  {
    id: 'n-other',
    chatId: chat.id,
    authorId: 'other-operator',
    body: 'Callback promised Friday',
    createdAt: 1_700_000_100_000,
    updatedAt: 1_700_000_200_000,
  },
];

await test('#905 thread header exposes internal notes toggle button', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, ChatThread, {
      chat,
      messages: [],
      onSendMessage: noopAsync,
      onRetrySendIntent: noopAsync,
      onSendReaction: noopAsync,
      onChangeMode: noopAsync,
      onBack: noop,
      onOpenInspector: noop,
    });
    assert.match(html, /wa-notes-trigger/);
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, language === 'en' ? /Internal notes/ : /ملاحظات داخلية/);
  }
});

await test('#905 notes panel renders internal-only badge and creator-only edit/delete actions', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, ConversationNotesPanel, {
      chatId: chat.id,
      onClose: noop,
      initialState: {
        kind: 'loaded',
        notes: sampleNotes,
        currentActorId: 'owner',
      },
    });
    assert.match(html, /id="wa-internal-notes"/);
    assert.match(html, language === 'en' ? /Internal only/ : /داخلية فقط/);
    assert.match(html, /Called him, waiting on documents/);
    assert.match(html, /Callback promised Friday/);
    assert.match(html, language === 'en' ? /\(edited\)/ : /\(معدّلة\)/);
    // Exactly one edit button and one delete button (only for the owner's note).
    const editMatches = html.match(/data-note-action="edit"/g) ?? [];
    const deleteMatches = html.match(/data-note-action="delete"/g) ?? [];
    assert.equal(editMatches.length, 1);
    assert.equal(deleteMatches.length, 1);
  }
});

await test('#905 notes panel renders empty and error states cleanly', () => {
  const emptyHtml = render('en', ConversationNotesPanel, {
    chatId: chat.id,
    onClose: noop,
    initialState: { kind: 'loaded', notes: [], currentActorId: 'owner' },
  });
  assert.match(emptyHtml, /No internal notes yet/);

  const errorHtml = render('en', ConversationNotesPanel, {
    chatId: chat.id,
    onClose: noop,
    initialState: { kind: 'error' },
  });
  assert.match(errorHtml, /Could not load internal notes/);
  assert.match(errorHtml, /Retry/);
});

await test('#905 notes panel renders load-more button only when nextCursor is present', () => {
  for (const language of ['ar', 'en']) {
    const withMore = render(language, ConversationNotesPanel, {
      chatId: chat.id,
      onClose: noop,
      initialState: {
        kind: 'loaded',
        notes: sampleNotes,
        currentActorId: 'owner',
        nextCursor: '1700000000000:n-own',
      },
    });
    assert.match(withMore, /data-note-action="load-more"/);
    assert.match(withMore, language === 'en' ? /Load older notes/ : /تحميل ملاحظات أقدم/);

    const withoutMore = render(language, ConversationNotesPanel, {
      chatId: chat.id,
      onClose: noop,
      initialState: {
        kind: 'loaded',
        notes: sampleNotes,
        currentActorId: 'owner',
        nextCursor: null,
      },
    });
    assert.doesNotMatch(withoutMore, /data-note-action="load-more"/);
  }
});

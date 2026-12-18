import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// The approval queue is where a customer waits on the owner. Each card has to say
// who is waiting and for how long, and the longest wait has to come first.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ModeratorDrawer } = await vite.ssrLoadModule('/src/components/ModeratorDrawer.tsx');

const render = (language, props) => renderToStaticMarkup(React.createElement(
  LocaleProvider, { initial: language },
  React.createElement(ModeratorDrawer, {
    view: 'drafts', onSelectChat: () => {}, onApproveDraft: async () => {}, onRejectDraft: async () => {}, ...props
  })
));
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

const minute = 60_000;
const draft = (id, chatId, ageMinutes) => ({
  id, chatId, incomingMessageId: 'in-' + id, incomingText: 'incoming ' + id, proposedReply: 'reply ' + id,
  reasoning: '', confidence: 0.7, status: 'pending', createdAt: Date.now() - ageMinutes * minute
});

await test('queue card names the contact instead of the raw WhatsApp id', () => {
  const html = render('en', {
    drafts: [draft('d1', '208123456789012@lid', 3)],
    contacts: { '208123456789012@lid': { name: 'Mona Adel', phone: '+20 100 123 4567' } }
  });
  const visible = text(html);
  assert.match(visible, /Mona Adel/);
  assert.match(visible, /\+20 100 123 4567/);
  assert.doesNotMatch(visible, /208123456789012/, 'internal LID must not be shown as the contact');
});

await test('a @lid chat never shows its internal number, even where the store saved it as phone or name', () => {
  const visible = text(render('en', {
    drafts: [draft('d1', '208123456789012@lid', 3), draft('d2', '208999888777666@lid', 2)],
    contacts: {
      '208123456789012@lid': { name: '+208123456789012', phone: '+208123456789012' },
      '208999888777666@lid': { name: 'Karim', phone: '+208999888777666' }
    }
  }));
  assert.doesNotMatch(visible, /208123456789012|208999888777666/);
  assert.match(visible, /Unsaved contact/);
  assert.match(visible, /Karim/);
});

await test('queue card falls back to the phone part of a phone-number chat id', () => {
  const visible = text(render('en', { drafts: [draft('d1', '201001234567@s.whatsapp.net', 3)] }));
  assert.match(visible, /201001234567/);
});

await test('queue card says how long the customer has been waiting', () => {
  assert.match(text(render('en', { drafts: [draft('d1', 'a@s.whatsapp.net', 12)] })), /Waiting 12 min/);
  assert.match(text(render('en', { drafts: [draft('d1', 'a@s.whatsapp.net', 125)] })), /Waiting 2 h/);
  assert.match(text(render('ar', { drafts: [draft('d1', 'a@s.whatsapp.net', 12)] })), /مستني من 12 دقيقة/);
});

await test('the customer who waited longest is first in the queue', () => {
  const html = render('en', {
    drafts: [draft('newest', 'a@s.whatsapp.net', 1), draft('oldest', 'b@s.whatsapp.net', 40), draft('middle', 'c@s.whatsapp.net', 10)]
  });
  const order = [...html.matchAll(/reply (newest|oldest|middle)/g)].map((m) => m[1]);
  assert.deepEqual(order, ['oldest', 'middle', 'newest']);
});

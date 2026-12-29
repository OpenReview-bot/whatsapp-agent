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
const { ContactAgreementsPanel } = await vite.ssrLoadModule('/src/components/ContactAgreementsPanel.tsx');
const render = (language, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language }, React.createElement(ContactAgreementsPanel, props)),
);

const chatId = '201000000923@s.whatsapp.net';
const agreement = (id, kind, body, status = 'open') => ({ id, chatId, kind, body, authorId: 'owner', status, createdAt: 1_700_000_000_000 });

await test('#923 agreements panel lists open agreements with their kind and a close button', () => {
  const html = render('en', {
    chatId,
    initialState: { kind: 'loaded', agreements: [agreement('a1', 'approval', 'Approves designs only on Fridays')] },
  });
  assert.match(html, /Standing agreements/);
  assert.match(html, /Approvals: <\/strong>Approves designs only on Fridays/);
  assert.match(html, />Close</);
  assert.match(html, /maxLength="280"/);
});

await test('#923 agreements panel says agreements never allow a send, a price or a policy change', () => {
  const html = render('ar', { chatId, initialState: { kind: 'loaded', agreements: [] } });
  assert.match(html, /عمرها ما تسمح بإرسال أو سعر أو تغيير سياسة/);
  assert.match(html, /مفيش اتفاقات لجهة الاتصال دي/);
});

await test('#923 a closed agreement shows as closed with no close button', () => {
  const html = render('en', {
    chatId,
    initialState: { kind: 'loaded', agreements: [agreement('a2', 'deadline', 'Invoice by the 5th', 'closed')] },
  });
  assert.match(html, /data-status="closed"/);
  assert.doesNotMatch(html, />Close</);
});

await test('#923 load failure offers a retry', () => {
  const html = render('en', { chatId, initialState: { kind: 'error' } });
  assert.match(html, /Could not load agreements/);
  assert.match(html, />Retry</);
});

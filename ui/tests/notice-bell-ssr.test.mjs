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
const { NoticeBell } = await vite.ssrLoadModule('/src/components/NoticeBell.tsx');
const render = (language, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language }, React.createElement(NoticeBell, props)),
);

const seeded = {
  unreadCount: 1,
  notices: [
    {
      id: 'n1', kind: 'webhook-alert', severity: 'warning', title: 'Webhook endpoint alert',
      body: 'Alert kind: dead_letter.', createdAt: Date.UTC(2026, 11, 27, 9), readAt: null,
    },
    {
      id: 'n2', kind: 'sla', severity: 'info', title: 'SLA breach', body: '',
      createdAt: Date.UTC(2026, 11, 27, 8), readAt: Date.UTC(2026, 11, 27, 8, 30),
    },
  ],
};

await test('#925 bell shows unread count and labelled dialog in both locales', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, { initial: seeded, defaultOpen: true });
    assert.match(html, /wa-notice-bell-badge[^>]*>1</);
    assert.match(html, /<section[^>]*wa-notice-panel/);
    assert.match(html, /Webhook endpoint alert/);
    assert.match(html, /SLA breach/);
    assert.match(html, /aria-expanded="true"/);
  }
  const en = render('en', { initial: seeded, defaultOpen: true });
  assert.match(en, /Operator notices \(1 unread\)/);
  assert.match(en, /Mark all read/);
});

await test('#925 bell hides the badge and shows the empty state at zero', () => {
  const html = render('en', { initial: { unreadCount: 0, notices: [] }, defaultOpen: true });
  assert.doesNotMatch(html, /wa-notice-bell-badge/);
  assert.match(html, /No active notices/);
});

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
const { AssignmentQueuePanel } = await vite.ssrLoadModule('/src/components/AssignmentQueuePanel.tsx');

const render = (language, props) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { initial: language }, React.createElement(AssignmentQueuePanel, props)),
);

const sampleSettings = {
  strategy: 'pick_next',
  defaultStrategy: 'manual',
  timeZone: 'UTC',
  members: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Nadia',
      role: 'support',
      workStartHour: 9,
      workEndHour: 17,
      active: true,
      optedOut: false,
      inWorkingHours: true,
      available: true,
      openAssignedCount: 2,
      lastAssignedAt: 1000,
    },
  ],
};

const sampleQueue = [
  { ticketId: 'ticket-001', position: 1, status: 'open', waitingSince: 1000, waitingMs: 65000, isGroup: false },
];

await test('#902 queue panel renders strategy controls and blind FIFO tickets without contact details', () => {
  for (const language of ['ar', 'en']) {
    const html = render(language, {
      initialSettings: sampleSettings,
      initialQueue: sampleQueue,
    });
    assert.match(html, language === 'en' ? /Assignment strategy/ : /استراتيجية الإسناد/);
    assert.match(html, /data-strategy="manual"/);
    assert.match(html, /data-strategy="round_robin"/);
    assert.match(html, /data-strategy="load_balanced"/);
    assert.match(html, /data-strategy="pick_next"/);
    assert.match(html, language === 'en' ? /Claim next/ : /استلام التالي/);
    assert.match(html, /#1/);
    assert.doesNotMatch(html, /@s\.whatsapp\.net/);
    assert.doesNotMatch(html, /\+201/);
  }
});

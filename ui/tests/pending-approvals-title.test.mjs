import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// In approval mode the owner keeps the dashboard in a background tab. The tab title
// is the one thing they see there, so it has to say when a customer is waiting.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { pendingTitle, syncPendingTitle } = await vite.ssrLoadModule('/src/hooks/usePendingApprovalsTitle.ts');

await test('title carries the number of drafts waiting for approval', () => {
  assert.equal(pendingTitle('WhatsApp Agent', 3), '(3) WhatsApp Agent');
  assert.equal(pendingTitle('WhatsApp Agent', 0), 'WhatsApp Agent');
  assert.equal(pendingTitle('WhatsApp Agent', 120), '(99+) WhatsApp Agent');
});

await test('count updates replace the old count and clear when the queue is empty', () => {
  const doc = { title: 'WhatsApp Agent' };
  syncPendingTitle(doc, 2);
  assert.equal(doc.title, '(2) WhatsApp Agent');
  syncPendingTitle(doc, 5);
  assert.equal(doc.title, '(5) WhatsApp Agent');
  syncPendingTitle(doc, 0);
  assert.equal(doc.title, 'WhatsApp Agent');
});

await test('the cockpit drives the tab title from its pending drafts', () => {
  const source = readFileSync(new URL('../src/components/DashboardCockpit.tsx', import.meta.url), 'utf8');
  assert.match(source, /usePendingApprovalsTitle\(pendingDraftChatIds\.length\)/);
});

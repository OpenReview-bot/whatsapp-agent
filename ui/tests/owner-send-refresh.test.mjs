import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// The composer keeps the owner's text and says "Could not send" whenever the send
// handler throws. That message is only true when the send itself failed: a reply that
// reached WhatsApp must not be reported as failed because the follow-up refresh did.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { sendThenRefresh } = await vite.ssrLoadModule('/src/lib/owner-send.ts');

await test('a sent reply is not reported as failed when the refresh fails', async () => {
  const applied = [];
  await sendThenRefresh({
    send: async () => ({ state: 'sent' }),
    refresh: async () => { throw new Error('network'); },
    isCurrent: () => true,
    apply: (messages) => applied.push(messages)
  });
  assert.deepEqual(applied, []);
});

await test('a failed send is reported even after the owner switched chats', async () => {
  await assert.rejects(sendThenRefresh({
    send: async () => ({ state: 'failed' }),
    refresh: async () => ({ messages: ['m'] }),
    isCurrent: () => false,
    apply: () => assert.fail('must not apply another chat\'s messages')
  }));
});

await test('a failed send still shows the thread so the owner can retry it', async () => {
  const applied = [];
  await assert.rejects(sendThenRefresh({
    send: async () => ({ state: 'failed' }),
    refresh: async () => ({ messages: ['failed-bubble'] }),
    isCurrent: () => true,
    apply: (m) => applied.push(m)
  }));
  assert.deepEqual(applied, [['failed-bubble']]);
});

await test('a request error from the send itself still reaches the composer', async () => {
  await assert.rejects(sendThenRefresh({
    send: async () => { throw new Error('offline'); },
    refresh: async () => assert.fail('no refresh after a failed request'),
    isCurrent: () => true,
    apply: () => {}
  }), /offline/);
});

await test('the refreshed thread is applied only to the chat it belongs to', async () => {
  const applied = [];
  await sendThenRefresh({ send: async () => ({ state: 'sent' }), refresh: async () => ({ messages: ['a'] }), isCurrent: () => true, apply: (m) => applied.push(m) });
  await sendThenRefresh({ send: async () => ({ state: 'sent' }), refresh: async () => ({ messages: ['b'] }), isCurrent: () => false, apply: (m) => applied.push(m) });
  assert.deepEqual(applied, [['a']]);
});

await test('the cockpit sends and retries through sendThenRefresh', () => {
  const source = readFileSync(new URL('../src/components/DashboardCockpit.tsx', import.meta.url), 'utf8');
  assert.equal((source.match(/sendThenRefresh\(\{/g) ?? []).length, 2);
});

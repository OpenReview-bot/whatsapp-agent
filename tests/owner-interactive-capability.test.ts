import { expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const ownerToken = ['local', 'synthetic', 'dashboard', 'owner', 'fixture'].join('-');
const capability = 'owner:interactive-send';
const path = '/api/runtime/capabilities';
const headers = { authorization: `Bearer ${ownerToken}` };

const unexpectedEffect = () => { throw new Error('Capability and denial checks must not bind or send'); };

function createFixture(store: MemoryStore, options: { ownerAuth: boolean; meta: boolean; configured: boolean }) {
  const service = new SendIntentService({
    memoryStore: store,
    sendText: unexpectedEffect,
    ...(options.configured ? {
      brandId: 'fixture-brand',
      interactiveTransport: { accountId: '123456789', send: unexpectedEffect },
      recipientDirectory: { bindRecipient: unexpectedEffect, revalidateRecipient: unexpectedEffect }
    } : {})
  });
  return createApiServer({
    memoryStore: store,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'synthetic' })), store),
    sse: new SSEBroadcaster(),
    dashboardToken: options.ownerAuth ? ownerToken : '',
    transportMode: options.meta ? 'meta-cloud' : 'baileys',
    sendIntents: service,
    capabilityMatrix: [
      { capability, enabled: true, reason: 'static setting must be ignored' },
      { capability: 'feature:interactive', enabled: true, reason: 'transport can encode interactive messages' }
    ],
  });
}

test('reports owner interactive sending only for an authenticated, configured Meta runtime', async () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    const fixtures = [
      { ownerAuth: true, meta: true, configured: true, expected: true },
      { ownerAuth: true, meta: true, configured: false, expected: false },
      { ownerAuth: true, meta: false, configured: true, expected: false },
      { ownerAuth: false, meta: true, configured: true, expected: false }
    ];
    for (const options of fixtures) {
      const app = createFixture(store, options);
      const response = await app.request(path, options.ownerAuth ? { headers } : {});
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const result: { capabilities: Array<{ capability: string; enabled: boolean; reason: string }> } = await response.json();
      expect(result.capabilities.filter((row) => row.capability === capability)).toEqual([
        { capability, enabled: options.expected, reason: expect.not.stringContaining('static setting') }
      ]);
      expect(result.capabilities).toContainEqual({
        capability: 'feature:interactive', enabled: true, reason: 'transport can encode interactive messages'
      });
      const rejected = await app.request('/api/chats/201000001234%40s.whatsapp.net/interactive', {
        method: 'POST',
        headers: options.ownerAuth ? headers : {},
      });
      expect(rejected.status).toBe(!options.ownerAuth ? 403 : options.expected ? 400 : 503);
    }
    const locked = createFixture(store, { ownerAuth: true, meta: true, configured: true });
    expect((await locked.request(path)).status).toBe(401);
  } finally {
    store.close();
  }
});

test('owner retries with the same key return the same accepted receipt without another send', async () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    const jid = '201000001234@s.whatsapp.net';
    const recipient = { brandId: 'fixture-brand', jid, aliasId: 'alias', contactId: 'contact', rawContactId: 'raw', identityVersion: 1 };
    const prompt = { kind: 'buttons' as const, body: 'Select a color', buttons: [{ id: 'green', title: 'Green' }] };
    let sends = 0;
    const service = new SendIntentService({
      memoryStore: store,
      sendText: unexpectedEffect,
      brandId: recipient.brandId,
      recipientDirectory: {
        bindRecipient: (input) => {
          expect(input).toEqual({ brandId: recipient.brandId, jid });
          return recipient;
        },
        revalidateRecipient: (input) => {
          expect(input).toEqual(recipient);
          return jid;
        }
      },
      interactiveTransport: {
        accountId: '123456789',
        send: (destination, payload) => {
          sends += 1;
          expect(destination).toBe(jid);
          expect(payload).toEqual(prompt);
          return Promise.resolve({ messageId: 'wamid.synthetic.interactive' });
        }
      }
    });
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'synthetic' })), store),
      sse: new SSEBroadcaster(),
      dashboardToken: ownerToken,
      transportMode: 'meta-cloud',
      sendIntents: service,
    });
    const send = (body: string) => app.request(`/api/chats/${encodeURIComponent(jid)}/interactive`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'synthetic-interactive-fixture' },
      body: JSON.stringify({ payload: { ...prompt, body } }),
    });
    const accepted = await send(prompt.body);
    expect(accepted.status).toBe(200);
    const receipt: unknown = await accepted.json();
    expect(receipt).toMatchObject({ success: true, state: 'accepted', needsReconciliation: false });
    const replayed = await send(prompt.body);
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual(receipt);
    expect((await send('Select a size')).status).toBe(409);
    expect(sends).toBe(1);
  } finally {
    store.close();
  }
});

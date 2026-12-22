import { afterEach, describe, expect, it } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { ReconcileRefusal, SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #215 slice 4 / AC-20: reconcile from evidence first; never blindly resend an uncertain send. */
const CHAT = '201111111111@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const input = (over: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui', sourceId: `m-${crypto.randomUUID()}`, sourceRevision: 1, actionKind: 'text',
  chatId: CHAT, text: 'Your order ships tomorrow', policyRevision: 1, ...over,
});

async function uncertainSend(over: Partial<SendIntentInput> = {}) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  let resends = 0;
  let failFirst = true;
  const service = new SendIntentService({
    memoryStore,
    sendText: async () => {
      if (failFirst) { failFirst = false; throw new Error('socket closed mid-send'); }
      resends += 1;
      return { messageId: `wamid-retry-${resends}` };
    },
  });
  const original = await service.sendText(input(over));
  expect(original.intent.state).toBe('uncertain');
  return { memoryStore, service, ledger: memoryStore.getSendLedger(), original: original.intent, resends: () => resends };
}

const echo = (memoryStore: MemoryStore, id: string, text: string, timestamp = Date.now()) =>
  memoryStore.addMessage({ id, chatId: CHAT, sender: 'me', text, timestamp, isFromMe: true, type: 'text' });

describe('evidence-first reconcile (#215 slice 4)', () => {
  it('a send the chat shows as delivered is reconciled as accepted and never resent', async () => {
    const { memoryStore, service, ledger, original, resends } = await uncertainSend();
    echo(memoryStore, 'wamid-original', 'Your order ships tomorrow');
    const verdict = service.reconcileUncertain(original.id);
    expect(verdict).toEqual({ verdict: 'landed', nativeMessageId: 'wamid-original', state: 'accepted' });
    expect(ledger.getIntent(original.id)).toMatchObject({ state: 'accepted', nativeMessageId: 'wamid-original' });
    expect(ledger.getEvents(original.id).map((event) => event.reason)).toContain('reconciled_from_evidence');
    // A retry after reconciliation is refused as not uncertain.
    const outcome = await service.retryUncertain(original.id, 'owner-1').then(() => 'resent', (error: unknown) => String(error));
    expect(outcome).toContain('Only uncertain intents');
    expect(resends()).toBe(0);
  });

  it('retry runs the evidence check first and refuses when the message already landed', async () => {
    const { memoryStore, service, original, resends } = await uncertainSend();
    echo(memoryStore, 'wamid-original', 'Your order ships tomorrow');
    let refusal: unknown;
    try {
      await service.retryUncertain(original.id, 'owner-1');
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ReconcileRefusal);
    expect(refusal).toMatchObject({ code: 'already_landed', evidence: { verdict: 'landed' } });
    expect(resends()).toBe(0);
  });

  it('two matching messages are ambiguous: nothing changes and nothing is resent', async () => {
    const { memoryStore, service, ledger, original, resends } = await uncertainSend();
    echo(memoryStore, 'wamid-a', 'Your order ships tomorrow');
    echo(memoryStore, 'wamid-b', 'Your order ships tomorrow');
    expect(service.reconcileUncertain(original.id)).toEqual({ verdict: 'ambiguous', matches: 2 });
    expect(ledger.getIntent(original.id)?.state).toBe('uncertain');
    let code = '';
    await service.retryUncertain(original.id, 'owner-1').catch((error: unknown) => { if (error instanceof ReconcileRefusal) code = error.code; });
    expect(code).toBe('ambiguous_evidence');
    expect(resends()).toBe(0);
  });

  it('with no evidence the retry goes ahead once, and the unproven check is on the record', async () => {
    const { memoryStore, service, ledger, original, resends } = await uncertainSend();
    // Messages that do not count: other text, a customer message, an old message, one already claimed.
    echo(memoryStore, 'wamid-other', 'Something else');
    memoryStore.addMessage({ id: 'in-1', chatId: CHAT, sender: CHAT, text: 'Your order ships tomorrow', timestamp: Date.now(), isFromMe: false, type: 'text' });
    echo(memoryStore, 'wamid-old', 'Your order ships tomorrow', Date.now() - 3_600_000);
    const retry = await service.retryUncertain(original.id, 'owner-1');
    expect(retry.intent.state).toBe('accepted');
    expect(resends()).toBe(1);
    expect(ledger.getEvents(original.id).map((event) => event.reason)).toContain('reconcile_unproven');
    // The retry's own echo is claimed by the retry, so a second retry with the same id is idempotent, not a resend.
    echo(memoryStore, retry.intent.nativeMessageId ?? '', 'Your order ships tomorrow');
    const again = await service.retryUncertain(original.id, 'owner-1');
    expect(again.intent.id).toBe(retry.intent.id);
    expect(resends()).toBe(1);
  });

  it('an unknown id is not uncertain, and with no echo a send stays unproven', async () => {
    const { service, original } = await uncertainSend();
    const other = service.reconcileUncertain('missing-id');
    expect(other).toEqual({ verdict: 'not_uncertain' });
    expect(service.reconcileUncertain(original.id).verdict).toBe('unproven');
  });

  it('REST: reconcile reports the verdict with the operation; a refused retry says why', async () => {
    const { memoryStore, service, original } = await uncertainSend();
    const server = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
      sendIntents: service,
    });
    const post = (path: string, body: unknown) => server.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post(`/api/send-intents/${original.id}/reconcile`, {})).status).toBe(400);
    const unproven = await post(`/api/send-intents/${original.id}/reconcile`, { confirm: true });
    expect(await unproven.json()).toMatchObject({ reconcile: { verdict: 'unproven' }, operation: { id: original.id, state: 'uncertain' } });
    echo(memoryStore, 'wamid-original', 'Your order ships tomorrow');
    const refused = await post(`/api/send-intents/${original.id}/retry`, { confirm: true });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'already_landed', evidence: { verdict: 'landed', nativeMessageId: 'wamid-original' } });
    expect((await post('/api/send-intents/missing/reconcile', { confirm: true })).status).toBe(404);
  });
});

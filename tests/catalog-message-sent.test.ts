import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { CatalogEnvelope } from '../src/domain/event-catalog';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe('message.sent catalog emission (#504 mirror substrate)', () => {
  test('an accepted UI send emits message.sent once at the outbox choke point with origin fields', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const seen: CatalogEnvelope[] = [];
    memory.getCrmStore().onCatalogEvent = (envelope) => seen.push(envelope);
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'wamid.sent1' }),
    });
    await service.sendText({
      sourceKind: 'ui', sourceId: 'mutation-1', sourceRevision: 1, actionKind: 'text',
      chatId: '201111111111@s.whatsapp.net', text: 'Hello customer', policyRevision: 1,
    });
    const sentEvents = seen.filter((e) => e.event === 'message.sent');
    expect(sentEvents).toHaveLength(1);
    expect(sentEvents[0]?.data).toMatchObject({
      chatId: '201111111111@s.whatsapp.net',
      text: 'Hello customer',
      status: 'accepted',
      messageId: 'wamid.sent1',
      sourceKind: 'ui',
      sourceId: 'mutation-1',
    });
  });

  test('a refused send (transport never accepted) emits no message.sent', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const seen: CatalogEnvelope[] = [];
    memory.getCrmStore().onCatalogEvent = (envelope) => seen.push(envelope);
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { throw Object.assign(new Error('not connected'), { code: 'WHATSAPP_NOT_CONNECTED' }); },
    });
    await service.sendText({
      sourceKind: 'ui', sourceId: 'mutation-2', sourceRevision: 1, actionKind: 'text',
      chatId: '201111111111@s.whatsapp.net', text: 'Never sent', policyRevision: 1,
    }).catch(() => undefined);
    expect(seen.filter((e) => e.event === 'message.sent')).toHaveLength(0);
  });

  test('the durable sink fires inside the enqueue transaction for every catalog event', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const durable: string[] = [];
    memory.getCrmStore().onCatalogEventDurable = (envelope) => durable.push(envelope.event);
    memory.getCrmStore().enqueueWebhookEvent('message.received', { chatId: '201111111111@s.whatsapp.net', messageId: 'wamid.x', text: 'hi' }, { source: 'baileys' });
    expect(durable).toEqual(['message.received']);
  });
});

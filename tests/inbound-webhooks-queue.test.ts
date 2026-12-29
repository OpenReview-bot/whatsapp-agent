import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { planRetrievalIntent } from '../src/ai/retrieval-intent-planner';
import { MemoryStore } from '../src/domain/memory-store';
import { InboundWebhookWorker } from '../src/webhooks/outbound-worker';
import { testDataDir } from './helpers/test-data-dir';

function createStore(name: string): MemoryStore {
  return new MemoryStore({ dataDir: testDataDir(name) });
}

describe('inbound webhook SQLite queue & anti-ban worker', () => {
  test('deduplicates idempotency keys and auto-cancels pending abandoned carts on order.created', () => {
    const memoryStore = createStore('wh-queue-dedup');
    const store = memoryStore.getInboundWebhookStore();
    const { summary } = store.createEndpoint({
      name: 'Salla Test',
      sourceType: 'salla',
      hmacSecret: 'my-secret-value',
    });

    const first = store.enqueueEvent({
      endpointId: summary.id,
      idempotencyKey: 'salla:cart.abandoned:c1',
      phoneE164: '966551234567',
      eventType: 'cart.abandoned',
      normalizedPayload: {
        eventType: 'cart.abandoned',
        externalId: 'c1',
        customerPhone: '966551234567',
      },
      renderedMessage: 'Cart reminder',
      scheduledAt: Date.now() + 3_600_000,
    });
    expect(first.duplicate).toBe(false);
    expect(first.job.status).toBe('pending');

    const dup = store.enqueueEvent({
      endpointId: summary.id,
      idempotencyKey: 'salla:cart.abandoned:c1',
      phoneE164: '966551234567',
      eventType: 'cart.abandoned',
      normalizedPayload: {
        eventType: 'cart.abandoned',
        externalId: 'c1',
        customerPhone: '966551234567',
      },
      renderedMessage: 'Cart reminder',
      scheduledAt: Date.now() + 3_600_000,
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.job.id).toBe(first.job.id);

    const order = store.enqueueEvent({
      endpointId: summary.id,
      idempotencyKey: 'salla:order.created:o1',
      phoneE164: '966551234567',
      eventType: 'order.created',
      normalizedPayload: {
        eventType: 'order.created',
        externalId: 'o1',
        referenceNumber: '#1042',
        customerPhone: '966551234567',
        isCashOnDelivery: true,
      },
      renderedMessage: 'Confirm order #1042',
      scheduledAt: Date.now(),
    });
    expect(order.cancelledAbandonedCount).toBe(1);
    const jobs = store.listQueue(10);
    const cartJob = jobs.find((j) => j.id === first.job.id);
    expect(cartJob?.status).toBe('cancelled');
    expect(cartJob?.lastError).toBe('auto_cancelled_order_created');
    memoryStore.close();
  });

  test('processes jobs sequentially with jitter, typing delay, and persists active order context memory', async () => {
    const memoryStore = createStore('wh-worker-send');
    const store = memoryStore.getInboundWebhookStore();
    const { summary } = store.createEndpoint({ name: 'Shopify Store', sourceType: 'shopify' });

    const now = 1_700_000_000_000;
    store.enqueueEvent({
      endpointId: summary.id,
      idempotencyKey: 'shopify:order.created:1',
      phoneE164: '966551112233',
      eventType: 'order.created',
      normalizedPayload: {
        eventType: 'order.created',
        externalId: '1',
        referenceNumber: '#1001',
        customerPhone: '966551112233',
        totalAmount: 250,
        currency: 'SAR',
        isCashOnDelivery: true,
      },
      renderedMessage: 'Please reply CONFIRM for order #1001',
      scheduledAt: now - 10,
      now,
    });
    store.enqueueEvent({
      endpointId: summary.id,
      idempotencyKey: 'shopify:order.created:2',
      phoneE164: '966552223344',
      eventType: 'order.created',
      normalizedPayload: {
        eventType: 'order.created',
        externalId: '2',
        referenceNumber: '#1002',
        customerPhone: '966552223344',
      },
      renderedMessage: 'Order #1002 received',
      scheduledAt: now - 5,
      now,
    });

    const sentCalls: Array<{ chatId: string; text: string; simulatedDelayMs?: number }> = [];
    const sleeps: number[] = [];
    const worker = new InboundWebhookWorker({
      store,
      memoryStore,
      isConnected: () => true,
      now: () => now,
      minJitterMs: 4000,
      maxJitterMs: 4000,
      typingMinMs: 2000,
      typingMaxMs: 2000,
      sleep: async (ms) => { sleeps.push(ms); },
      getDelivery: () => ({
        sendSystemText: async (input) => {
          sentCalls.push({ chatId: input.chatId, text: input.text, simulatedDelayMs: input.simulatedDelayMs });
          return {
            intent: {
              id: `intent-${sentCalls.length}`,
              payloadHash: createHash('sha256').update(input.text).digest('hex'),
              sourceKind: input.sourceKind,
              sourceId: input.sourceId,
              sourceRevision: input.sourceRevision,
              actionKind: 'text',
              chatId: input.chatId,
              text: input.text,
              state: 'accepted',
              policyRevision: input.policyRevision,
              attemptCount: 1,
              nextAttemptAt: now,
              createdAt: now,
              updatedAt: now,
              nativeMessageId: `wa-${sentCalls.length}`,
            },
            duplicate: false,
          };
        },
      }),
    });

    const processed = await worker.drainDue(10);
    expect(processed).toBe(2);
    expect(sentCalls.length).toBe(2);
    expect(sentCalls[0]?.simulatedDelayMs).toBe(2000);
    expect(sleeps).toEqual([4000]);

    // Short COD confirmation reply ("تأكيد") skips general retrieval yet retains [SYSTEM EVENT CONTEXT].
    const chatId = '966551112233@s.whatsapp.net';
    const plan = planRetrievalIntent('تمام');
    expect(plan.shouldRetrieve).toBe(false);
    const memories = memoryStore.getContactMemories('default', chatId);
    const retainedOnShortAck = memories.filter((m) => m.content.startsWith('[SYSTEM EVENT CONTEXT]'));
    expect(retainedOnShortAck.length).toBe(1);
    expect(retainedOnShortAck[0]?.content).toContain('#1001');
    expect(store.getQueueStats().sent).toBe(2);
    memoryStore.close();
  });

  test('retries transient errors with exponential backoff and marks failed after 3 attempts', async () => {
    const memoryStore = createStore('wh-worker-retry');
    const store = memoryStore.getInboundWebhookStore();
    const { summary } = store.createEndpoint({ name: 'Retry Store', sourceType: 'generic' });

    let clock = 1_700_000_000_000;
    const queued = store.enqueueEvent({
      endpointId: summary.id,
      idempotencyKey: 'generic:order.created:r1',
      phoneE164: '966553334455',
      eventType: 'order.created',
      normalizedPayload: { eventType: 'order.created', externalId: 'r1', customerPhone: '966553334455' },
      renderedMessage: 'Retry test',
      scheduledAt: clock,
      now: clock,
    });

    const worker = new InboundWebhookWorker({
      store,
      memoryStore,
      isConnected: () => true,
      now: () => clock,
      minJitterMs: 0,
      maxJitterMs: 0,
      sleep: async () => {},
      getDelivery: () => ({
        sendSystemText: async () => { throw new Error('transient_network_error'); },
      }),
    });

    await worker.drainDue(1);
    let row = store.listQueue(10).find((j) => j.id === queued.job.id);
    expect(row?.status).toBe('pending');
    expect(row?.attempts).toBe(1);
    expect(row?.scheduledAt).toBeGreaterThan(clock);

    clock = row?.scheduledAt ?? clock;
    await worker.drainDue(1);
    row = store.listQueue(10).find((j) => j.id === queued.job.id);
    expect(row?.status).toBe('pending');
    expect(row?.attempts).toBe(2);

    clock = row?.scheduledAt ?? clock;
    await worker.drainDue(1);
    row = store.listQueue(10).find((j) => j.id === queued.job.id);
    expect(row?.status).toBe('failed');
    expect(row?.attempts).toBe(3);
    memoryStore.close();
  });
});

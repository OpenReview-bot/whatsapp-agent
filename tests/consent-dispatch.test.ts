import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';

// #211 (ledger-internal leg): consent is rechecked at dispatch for
// automated proactive sends; named classes stay exempt.

const CHAT = '201111111111@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(consent: (chatId: string) => 'clear' | 'suppressed' | 'unknown') {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  let sent = 0;
  const service = new SendIntentService({
    memoryStore,
    consent,
    sendText: async () => { sent += 1; return { messageId: `native-${sent}` }; },
  });
  return { service, ledger: memoryStore.getSendLedger(), sentCount: () => sent };
}

const input = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'autopilot',
  sourceId: `proactive-${crypto.randomUUID()}`,
  sourceRevision: 1,
  actionKind: 'text',
  chatId: CHAT,
  text: 'Checking in',
  policyRevision: 1,
  ...overrides,
});

describe('#211 consent-aware dispatch', () => {
  test('an opt-out recorded after queuing stops an automated proactive send with a typed reason', async () => {
    const { service, ledger, sentCount } = setup(() => 'suppressed');
    const intent = ledger.createIntent(input());
    const result = await service.dispatch(intent.id);
    expect(result.intent.state).toBe('failed');
    expect(ledger.getEvents(intent.id).at(-1)?.reason).toBe('consent_revoked');
    expect(sentCount()).toBe(0);
  });

  test('a record that cannot answer (or throws) defers instead of clearing', async () => {
    for (const consent of [() => 'unknown' as const, (): 'clear' => { throw new Error('store locked'); }]) {
      const { service, ledger, sentCount } = setup(consent);
      const intent = ledger.createIntent(input());
      const now = Date.now();
      const result = await service.dispatch(intent.id, now);
      expect(result.intent.state).toBe('queued');
      expect(result.intent.nextAttemptAt).toBe(now + 60_000);
      expect(ledger.getEvents(intent.id).at(-1)?.reason).toBe('consent_unknown');
      expect(sentCount()).toBe(0);
    }
  });

  test('clear consent sends as before', async () => {
    const { service, ledger, sentCount } = setup(() => 'clear');
    const result = await service.dispatch(ledger.createIntent(input()).id);
    expect(['accepted', 'delivered', 'read']).toContain(result.intent.state);
    expect(sentCount()).toBe(1);
  });

  test('named exemptions: a reply to the customer, an owner send, and a transactional reminder', async () => {
    const exempt: Array<Partial<SendIntentInput>> = [
      { replyToMessageId: 'inbound-1' },
      { sourceKind: 'ui' },
      { sourceKind: 'draft' },
      { transactional: true },
    ];
    for (const overrides of exempt) {
      const { service, ledger, sentCount } = setup(() => 'suppressed');
      const result = await service.dispatch(ledger.createIntent(input(overrides)).id);
      expect(['accepted', 'delivered', 'read']).toContain(result.intent.state);
      expect(sentCount()).toBe(1);
    }
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { sendOperationView } from '../src/domain/send-operation';
import { fairSelect, type SendIntentInput } from '../src/domain/send-ledger';
import { isQuietHour, quietHoursEnd, quietHoursFromEnv, type QuietHours } from '../src/domain/quiet-hours';

// #211 (ledger-internal leg): consent is rechecked at dispatch for
// automated proactive sends; named classes stay exempt.

const CHAT = '201111111111@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(consent: (chatId: string) => 'clear' | 'suppressed' | 'unknown', quietHours?: QuietHours) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  let sent = 0;
  const service = new SendIntentService({
    memoryStore,
    consent,
    ...(quietHours ? { quietHours: () => quietHours } : {}),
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

const hourNow = (now: number) => new Date(now).getUTCHours();
const at = (hour: number) => Date.UTC(2026, 11, 22, hour, 30);

const windowAround = (now: number): QuietHours => ({ from: hourNow(now), to: (hourNow(now) + 1) % 24, timeZone: 'UTC' });

const windowAway = (now: number): QuietHours => ({ from: (hourNow(now) + 2) % 24, to: (hourNow(now) + 3) % 24, timeZone: 'UTC' });

describe('#211 quiet hours at dispatch', () => {

  test('an automated proactive send inside quiet hours is held to the window end, then sends', async () => {
    const now = Date.now();
    const quiet = windowAround(now);
    const { service, ledger, sentCount } = setup(() => 'clear', quiet);
    const intent = ledger.createIntent(input());
    const held = await service.dispatch(intent.id, now);
    const end = quietHoursEnd(now, 'UTC', quiet.to);
    expect(held.intent.state).toBe('queued');
    expect(held.intent.nextAttemptAt).toBe(end);
    expect(new Date(end).getUTCHours()).toBe(quiet.to);
    expect(new Date(end).getUTCMinutes()).toBe(0);
    expect(ledger.getEvents(intent.id).map((event) => event.reason)).toContain('quiet_hours');
    expect(sentCount()).toBe(0);
    const later = await service.dispatch(intent.id, end);
    expect(['accepted', 'delivered', 'read']).toContain(later.intent.state);
    expect(sentCount()).toBe(1);
  });

  test('outside quiet hours an automated proactive send goes out', async () => {
    const now = Date.now();
    const { service, ledger, sentCount } = setup(() => 'clear', windowAway(now));
    const result = await service.dispatch(ledger.createIntent(input()).id, now);
    expect(['accepted', 'delivered', 'read']).toContain(result.intent.state);
    expect(sentCount()).toBe(1);
  });

  test('a revoked opt-out still fails terminally inside quiet hours (consent runs first)', async () => {
    const now = Date.now();
    const { service, ledger, sentCount } = setup(() => 'suppressed', windowAround(now));
    const intent = ledger.createIntent(input());
    const result = await service.dispatch(intent.id, now);
    expect(result.intent.state).toBe('failed');
    expect(ledger.getEvents(intent.id).map((event) => event.reason)).toContain('consent_revoked');
    expect(ledger.getEvents(intent.id).map((event) => event.reason)).not.toContain('quiet_hours');
    expect(sentCount()).toBe(0);
  });

  test('named exemptions send during quiet hours', async () => {
    const now = Date.now();
    const exempt: Array<Partial<SendIntentInput>> = [
      { replyToMessageId: 'inbound-1' },
      { sourceKind: 'ui' },
      { sourceKind: 'draft' },
      { transactional: true },
    ];
    for (const overrides of exempt) {
      const { service, ledger, sentCount } = setup(() => 'clear', windowAround(now));
      const result = await service.dispatch(ledger.createIntent(input(overrides)).id, now);
      expect(['accepted', 'delivered', 'read']).toContain(result.intent.state);
      expect(sentCount()).toBe(1);
    }
  });

  test('window math wraps past midnight and an equal pair means no window', () => {
    const night: QuietHours = { from: 21, to: 9, timeZone: 'UTC' };
    expect(isQuietHour(at(22), night)).toBe(true);
    expect(isQuietHour(at(3), night)).toBe(true);
    expect(isQuietHour(at(9), night)).toBe(false);
    expect(isQuietHour(at(20), night)).toBe(false);
    expect(isQuietHour(at(12), { from: 5, to: 5, timeZone: 'UTC' })).toBe(false);
    expect(quietHoursEnd(at(22), 'UTC', 9)).toBe(Date.UTC(2026, 11, 23, 9, 0));
    // Cairo is UTC+2 in December: 23:30 local is 21:30Z, and the window ends at 09:00 local (07:00Z).
    expect(isQuietHour(at(21), { from: 21, to: 9, timeZone: 'Africa/Cairo' })).toBe(true);
    expect(quietHoursEnd(at(21), 'Africa/Cairo', 9)).toBe(Date.UTC(2026, 11, 23, 7, 0));
  });

  test('env config: unset is off, a valid pair parses, anything malformed throws', () => {
    expect(quietHoursFromEnv({})).toBeUndefined();
    expect(quietHoursFromEnv({ AGENT_PROACTIVE_QUIET_HOURS: ' ' })).toBeUndefined();
    expect(quietHoursFromEnv({ AGENT_PROACTIVE_QUIET_HOURS: '21-9', AGENT_PROACTIVE_QUIET_TZ: 'Africa/Cairo' }))
      .toEqual({ from: 21, to: 9, timeZone: 'Africa/Cairo' });
    expect(quietHoursFromEnv({ AGENT_PROACTIVE_QUIET_HOURS: '22-7' })?.timeZone)
      .toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    for (const bad of ['21', '24-9', '21-24', 'nine-five', '21:00-09:00']) {
      expect(() => quietHoursFromEnv({ AGENT_PROACTIVE_QUIET_HOURS: bad })).toThrow('AGENT_PROACTIVE_QUIET_HOURS');
    }
    expect(() => quietHoursFromEnv({ AGENT_PROACTIVE_QUIET_HOURS: '21-9', AGENT_PROACTIVE_QUIET_TZ: 'Mars/Olympus' }))
      .toThrow('AGENT_PROACTIVE_QUIET_TZ');
  });
});

const queued = (chatId: string, n: number) => ({ chatId, id: `${chatId}-${n}` });

describe('#211 fair batch selection', () => {

  test('round-robin across chats, each chat keeps its own order, bounded by the limit', () => {
    const backlog = [queued('a', 1), queued('a', 2), queued('a', 3), queued('a', 4), queued('b', 1), queued('a', 5), queued('c', 1), queued('b', 2)];
    expect(fairSelect(backlog, 5).map((item) => item.id)).toEqual(['a-1', 'b-1', 'c-1', 'a-2', 'b-2']);
    expect(fairSelect(backlog, 100).map((item) => item.id)).toEqual(['a-1', 'b-1', 'c-1', 'a-2', 'b-2', 'a-3', 'a-4', 'a-5']);
    expect(fairSelect(backlog, 0)).toEqual([]);
    expect(fairSelect([], 5)).toEqual([]);
  });

  test('one chat\'s backlog cannot starve another chat in a saturated sweep', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    const OTHER = '202222222222@s.whatsapp.net';
    for (const id of [CHAT, OTHER]) memoryStore.saveChat({ id, name: id, unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const sentTo: string[] = [];
    const service = new SendIntentService({
      memoryStore,
      sendText: async (chatId) => { sentTo.push(chatId); return { messageId: `native-${sentTo.length}` }; },
    });
    const ledger = memoryStore.getSendLedger();
    // Thirty queued sends for one chat, then one for another chat: oldest-first would take only the first chat.
    for (let index = 0; index < 30; index++) ledger.createIntent(input({ sourceId: `burst-${index}`, text: `part ${index}` }));
    ledger.createIntent(input({ chatId: OTHER, sourceId: 'other-1' }));
    const now = Date.now() + 1000;
    // Only the picked intents load their full payload; deferred ones are read as ids and chats.
    const realGetIntent = ledger.getIntent.bind(ledger);
    let payloadLoads = 0;
    ledger.getIntent = (id: string) => { payloadLoads += 1; return realGetIntent(id); };
    const fair = ledger.dueFair(now, 5);
    ledger.getIntent = realGetIntent;
    expect(payloadLoads).toBe(5);
    expect(fair.intents.map((intent) => intent.chatId)).toContain(OTHER);
    expect(fair.intents.length).toBe(5);
    expect(fair.deferred).toBe(26);
    const results = await service.dispatchDue(now, 5);
    expect(results.length).toBe(5);
    expect(sentTo).toContain(OTHER);
    // The first chat's sends still go in their own order across sweeps.
    const firstChatTexts = ledger.due(now + 1, 100).filter((intent) => intent.chatId === CHAT).map((intent) => intent.text);
    expect(firstChatTexts[0]).toBe('part 4');
    expect(firstChatTexts.length).toBe(26);
  });
});

describe('#211 verdict on the operation view', () => {
  test('a quiet-hours hold reads as held until the window end; a revoked opt-out reads as stopped', async () => {
    const now = Date.now() + 1000;
    const quiet = windowAround(now);
    const held = setup(() => 'clear', quiet);
    const parked = held.ledger.createIntent(input());
    await held.service.dispatch(parked.id, now);
    const end = quietHoursEnd(now, 'UTC', quiet.to);
    expect(sendOperationView(held.ledger, parked.id, now)?.verdict).toEqual({ kind: 'held', reason: 'quiet_hours', until: end });
    // Once the window has passed the hold no longer applies.
    expect(sendOperationView(held.ledger, parked.id, end + 1)?.verdict).toBeUndefined();

    const revoked = setup(() => 'suppressed');
    const stopped = revoked.ledger.createIntent(input());
    await revoked.service.dispatch(stopped.id, now);
    expect(sendOperationView(revoked.ledger, stopped.id, now)?.verdict).toEqual({ kind: 'stopped', reason: 'consent_revoked' });
  });

  test('a fresh queued operation and a sent one carry no verdict', async () => {
    const { service, ledger } = setup(() => 'clear');
    const fresh = ledger.createIntent(input());
    expect(sendOperationView(ledger, fresh.id)?.verdict).toBeUndefined();
    await service.dispatch(fresh.id, Date.now() + 1000);
    expect(sendOperationView(ledger, fresh.id)?.verdict).toBeUndefined();
  });
});

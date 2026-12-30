import { describe, expect, it } from 'bun:test';
import { createReplyTextPreparation, type ReplyTextBubble, type ReplyTextLedger } from '../src/agent/reply-text-preparation';
import { replyDelayDefersTyping } from '../src/agent/reply-typing';
import type { PacingRecord } from '../src/domain/send-ledger';

const CHAT = '201000000088@s.whatsapp.net';

function bubble(overrides: Partial<ReplyTextBubble> = {}): ReplyTextBubble {
  return { id: 'intent-1', chatId: CHAT, batchOrdinal: 0, simulatedDelayMs: 3_000, ...overrides };
}

const readTimeline = (readMarkedAt: number): PacingRecord => ({
  v: 1, sampledDelayMs: 0, burstCloseAt: 0, deadlineAt: 0, thinkMs: 0, bubbles: [], presenceCapMs: 0, deferralUsedMs: 0, readMarkedAt
});

function ledger(log: string[], readMarkedAt?: number): ReplyTextLedger {
  return {
    batchFirst: () => (readMarkedAt === undefined ? undefined : { id: 'intent-0', pacing: readTimeline(readMarkedAt) }),
    markPacingRead: (id) => { log.push(`ledger-read:${id}`); },
  };
}

function baileys(log: string[]) {
  return {
    markRead: async () => { log.push('read'); return true; },
    sendChatPresence: async (_chatId: string, state: 'composing' | 'paused') => { log.push(state); },
  };
}

describe('reply text preparation on Baileys', () => {
  it('shows typing for the whole planned wait, after the read mark', async () => {
    const log: string[] = [];
    const prepare = createReplyTextPreparation({
      readReceipts: () => true, ledger: () => ledger(log), metaClient: undefined, whatsappClient: baileys(log),
      sleep: async (ms) => { log.push(`wait:${ms}`); },
    });
    await prepare(bubble(), 'inbound-1');
    expect(log).toEqual(['read', 'ledger-read:intent-1', 'composing', 'wait:3000', 'paused']);
  });

  it('marks read once and still types for a later bubble', async () => {
    const log: string[] = [];
    const prepare = createReplyTextPreparation({
      readReceipts: () => true, ledger: () => ledger(log, 1), metaClient: undefined, whatsappClient: baileys(log),
      sleep: async (ms) => { log.push(`wait:${ms}`); },
    });
    await prepare(bubble({ batchOrdinal: 1, batchId: 'batch-1', simulatedDelayMs: 1_200 }), 'inbound-1');
    expect(log).toEqual(['composing', 'wait:1200', 'paused']);
  });

  it('sends no typing when the bubble has no wait', async () => {
    const log: string[] = [];
    const prepare = createReplyTextPreparation({
      readReceipts: () => false, ledger: () => ledger(log), metaClient: undefined, whatsappClient: baileys(log),
      sleep: async (ms) => { log.push(`wait:${ms}`); },
    });
    await prepare(bubble({ simulatedDelayMs: 0 }), 'inbound-1');
    expect(log).toEqual([]);
  });

  it('keeps the wait when the typing signal fails', async () => {
    const log: string[] = [];
    const prepare = createReplyTextPreparation({
      readReceipts: () => false, ledger: () => ledger(log), metaClient: undefined,
      whatsappClient: { markRead: async () => true, sendChatPresence: async () => { throw new Error('offline'); } },
      sleep: async (ms) => { log.push(`wait:${ms}`); },
    });
    await prepare(bubble(), 'inbound-1');
    expect(log).toEqual(['wait:3000']);
  });
});

describe('reply text preparation on Meta Cloud', () => {
  it('uses the typing indicator, which also marks the message read', async () => {
    const log: string[] = [];
    let clock = 0;
    const prepare = createReplyTextPreparation({
      readReceipts: () => true, ledger: () => ledger(log), whatsappClient: baileys(log),
      metaClient: {
        sendTypingIndicator: async () => { log.push('meta-typing'); clock += 500; },
        markRead: async () => { log.push('meta-read'); },
      },
      sleep: async (ms) => { log.push(`wait:${ms}`); }, now: () => clock,
    });
    await prepare(bubble(), 'inbound-1');
    expect(log).toEqual(['meta-typing', 'ledger-read:intent-1', 'wait:2500']);
  });
});

describe('typing while an owner reply delay is set (#508)', () => {
  it('leaves typing to the planned wait before the first bubble', () => {
    expect(replyDelayDefersTyping({ replyDelayMaxSeconds: 120 })).toBe(true);
    expect(replyDelayDefersTyping({ replyDelayMaxSeconds: 0 })).toBe(false);
    expect(replyDelayDefersTyping({})).toBe(false);
  });
});

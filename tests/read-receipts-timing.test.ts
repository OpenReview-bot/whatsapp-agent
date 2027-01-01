import { describe, expect, it } from 'bun:test';
import { markAdmissionRead } from '../src/agent/admission-read';
import { markReplyReadIfNeeded } from '../src/agent/reply-text-preparation';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import { planPacing } from '../src/domain/pacing-plan';
import type { SendIntent } from '../src/domain/send-ledger';

function makeAdmissionStore(agentMode: 'autopilot' | 'copilot' | 'human') {
  const marked = new Map<string, number>();
  return {
    marked,
    getChat: () => ({ agentMode }),
    getInboundJobLedger: () => ({
      readMarkedAt: (id: string) => marked.get(id),
      markReadMarked: (id: string, at: number) => {
        marked.set(id, at);
      },
    }),
  };
}

describe('readReceiptsTiming (#1040 item 6)', () => {
  it('validates on_arrival and at_reply in decodeAssistantSettings', () => {
    expect(decodeAssistantSettings({ persona: { readReceiptsTiming: 'on_arrival' } })).toEqual({
      persona: { readReceiptsTiming: 'on_arrival' },
    });
    expect(decodeAssistantSettings({ persona: { readReceiptsTiming: 'at_reply' } })).toEqual({
      persona: { readReceiptsTiming: 'at_reply' },
    });
    expect(decodeAssistantSettings({ persona: { readReceiptsTiming: 'never_ever' } })).toBeNull();
  });

  it('keeps readAtMs=-1 when readReceipts is false and 0 when true', () => {
    const off = planPacing({
      inboundChars: 40,
      bubbles: [{ chars: 20 }],
      elapsedSinceBurstMs: 0,
      settings: { readReceipts: false, readReceiptsTiming: 'at_reply' },
    });
    expect(off.readAtMs).toBe(-1);

    const atReply = planPacing({
      inboundChars: 40,
      bubbles: [{ chars: 20 }],
      elapsedSinceBurstMs: 0,
      settings: { readReceipts: true, readReceiptsTiming: 'at_reply' },
    });
    expect(atReply.readAtMs).toBe(0);
  });

  it('skips admission markRead when readReceiptsTiming is at_reply', async () => {
    const calls: string[] = [];
    const store = makeAdmissionStore('autopilot');
    const result = await markAdmissionRead(
      {
        readReceipts: true,
        readReceiptsTiming: 'at_reply',
        memoryStore: store,
        metaClient: undefined,
        whatsappClient: {
          markRead: async (_chatId, msgId) => {
            calls.push(msgId);
            return true;
          },
        },
      },
      { chatId: '201000000001@s.whatsapp.net', id: 'm-1' },
    );
    expect(result).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('marks read on admission when readReceiptsTiming is on_arrival (default)', async () => {
    const calls: string[] = [];
    const store = makeAdmissionStore('autopilot');
    const result = await markAdmissionRead(
      {
        readReceipts: true,
        memoryStore: store,
        metaClient: undefined,
        whatsappClient: {
          markRead: async (_chatId, msgId) => {
            calls.push(msgId);
            return true;
          },
        },
      },
      { chatId: '201000000001@s.whatsapp.net', id: 'm-2' },
    );
    expect(typeof result).toBe('number');
    expect(calls).toEqual(['m-2']);
  });

  it('marks read once via markReplyReadIfNeeded across Baileys and Meta paths', async () => {
    const markedPacing = new Map<string, number>();
    const baileysCalls: string[] = [];
    const ledger = {
      batchFirst: () => undefined,
      markPacingRead: (id: string, at: number) => markedPacing.set(id, at),
    };

    const okFirst = await markReplyReadIfNeeded(
      {
        readReceipts: () => true,
        ledger: () => ledger,
        metaClient: undefined,
        whatsappClient: {
          markRead: async (_chat, id) => {
            baileysCalls.push(id);
            return true;
          },
        },
      },
      { id: 'intent-1', chatId: '201000000001@s.whatsapp.net', batchOrdinal: 0, batchId: undefined, pacing: undefined },
      'm-3',
    );
    expect(okFirst).toBe(true);
    expect(baileysCalls).toEqual(['m-3']);
    expect(markedPacing.has('intent-1')).toBe(true);

    const existingPacing: NonNullable<SendIntent['pacing']> = {
      v: 1,
      sampledDelayMs: 0,
      burstCloseAt: 0,
      deadlineAt: 0,
      thinkMs: 0,
      bubbles: [],
      readMarkedAt: Date.now(),
      presenceCapMs: 0,
      deferralUsedMs: 0,
    };
    const already = await markReplyReadIfNeeded(
      {
        readReceipts: () => true,
        ledger: () => ledger,
        metaClient: undefined,
        whatsappClient: {
          markRead: async (_chat, id) => {
            baileysCalls.push(id);
            return true;
          },
        },
      },
      { id: 'intent-1', chatId: '201000000001@s.whatsapp.net', batchOrdinal: 0, batchId: undefined, pacing: existingPacing },
      'm-3',
    );
    expect(already).toBe(false);
    expect(baileysCalls).toEqual(['m-3']);

    const metaCalls: string[] = [];
    const metaOk = await markReplyReadIfNeeded(
      {
        readReceipts: () => true,
        ledger: () => ledger,
        metaClient: {
          markRead: async (id) => {
            metaCalls.push(id);
            return true;
          },
        },
        whatsappClient: undefined,
      },
      { id: 'intent-2', chatId: '201000000001@s.whatsapp.net', batchOrdinal: 0, batchId: undefined, pacing: undefined },
      'm-4',
    );
    expect(metaOk).toBe(true);
    expect(metaCalls).toEqual(['m-4']);
  });
});

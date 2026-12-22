import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #332: a bubble withdrawn because the customer wrote again is never in the history, so the next
// turn has to be told about it explicitly - otherwise it restates what was already dropped.
const CHAT = '201000000332@s.whatsapp.net';
const NOW = Date.now();

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

async function runTurn(withdrawn: Array<{ text: string; at: number }>, laterReply = false) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  const prompts: string[] = [];
  const gemini = llmProviderFromGeminiStub({
    generateContent: async (contents) => {
      prompts.push(JSON.stringify(contents));
      return { text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'تمام', reasoning: 'ok', confidence: 0.95 }) };
    },
  });
  const moderator = new ModeratorAgent(gemini, memory);
  const message = { id: 'm-1', chatId: CHAT, sender: CHAT, text: 'لا خلاص مش عايز الشحن', timestamp: NOW, isFromMe: false, isGroup: false, type: 'text' as const };
  memory.addMessage(message);
  memory.setChatMode(CHAT, 'autopilot');

  const ledger = memory.getSendLedger();
  for (const [index, entry] of withdrawn.entries()) {
    const created = ledger.createTextBatch([{
      sourceKind: 'autopilot',
      sourceId: `${CHAT}:m-0:part-${index + 2}-of-3`,
      sourceRevision: 1,
      actionKind: 'text',
      chatId: CHAT,
      text: entry.text,
      policyRevision: 1,
    }], entry.at)[0];
    if (!created) throw new Error('the ledger did not create the bubble');
    ledger.supersede(created.intent.id, 'superseded_by_newer_inbound', entry.at);
  }

  if (laterReply) {
    const sent = ledger.createIntent({
      sourceKind: 'autopilot', sourceId: 'later-turn', sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'New reply', policyRevision: 1,
    }, NOW - 600);
    const claim = ledger.claim(sent.id, 'worker', NOW - 500);
    if (!claim) throw new Error('Expected a send claim');
    ledger.accepted(sent.id, claim.attempt.id, 'later-id', NOW - 400);
  }
  await moderator.processInboundMessage(message);
  return prompts.join('\n');
}

describe('the next turn is told what was withdrawn (#332)', () => {
  it('names the withdrawn bubbles in the prompt', async () => {
    const prompt = await runTurn([{ text: 'الشحن بياخد ٣ أيام عمل', at: NOW - 1000 }]);
    expect(prompt).toContain('اتلغت قبل الإرسال');
    expect(prompt).toContain('الشحن بياخد ٣ أيام عمل');
  });

  it('says nothing about withdrawals when there are none', async () => {
    const prompt = await runTurn([]);
    expect(prompt).not.toContain('اتلغت قبل الإرسال');
  });

  it('remembers a dropped reply across a newer burst, until another reply is accepted', async () => {
    const entry = { text: 'لسه العرض القديم موجود', at: NOW - 2000 };
    expect(await runTurn([entry])).toContain(entry.text);
    expect(await runTurn([entry], true)).not.toContain(entry.text);
  });

  it('ignores expired withdrawal context', async () => {
    const prompt = await runTurn([{ text: 'رد قديم اتلغى', at: NOW - 120_000 }]);
    expect(prompt).not.toContain('رد قديم اتلغى');
  });
});

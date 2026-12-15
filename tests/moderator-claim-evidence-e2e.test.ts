import { afterEach, describe, expect, it } from 'bun:test';
import type { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { MemoryStore } from '../src/domain/memory-store';

// #320: the whole way through the moderator, not just the seam. A real turn runs the tool loop,
// the official catalog tool answers, and the reply that restates what it returned is sent while a
// reply with a number the catalog never returned is drafted.
const CHAT = '201000000322@s.whatsapp.net';
const BRAND = 'default';

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const handle of open.splice(0)) handle.close();
});

/** A registry whose one official read tool answers with the catalog this turn. */
function catalogRegistry(catalog: unknown): ToolRegistry {
  const journal = new ActionJournal({ dbPath: ':memory:' });
  open.push(journal);
  const registry = new ToolRegistry(journal);
  registry.register(BRAND, {
    name: 'catalog_lookup',
    kind: 'read',
    scope: 'sales',
    description: 'Look up the price of a package',
    trust: 'official',
    validate: (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null,
    execute: async () => catalog,
  });
  return registry;
}

/** First model call asks for the catalog; every later one answers with the decision JSON. */
function loopGemini(replyText: string, action = 'reply'): { gemini: Pick<GeminiClient, 'generateContent'>; calls: () => number } {
  let calls = 0;
  const gemini: Pick<GeminiClient, 'generateContent'> = {
    generateContent: async () => {
      calls += 1;
      if (calls === 1) {
        return { text: '', functionCalls: [{ name: 'catalog_lookup', args: { sku: 'gold' } }] };
      }
      return {
        text: JSON.stringify({ action, intent: 'general_faq', replyText, reasoning: 'answer', confidence: 0.95 }),
        functionCalls: [],
      };
    },
  };
  return { gemini, calls: () => calls };
}

async function runTurn(replyText: string, catalog: unknown, action = 'reply') {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  open.push(memory);
  const loop = loopGemini(replyText, action);
  const moderator = new ModeratorAgent(loop.gemini, memory, { toolRegistry: catalogRegistry(catalog), brandId: BRAND });
  const message = { id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: 'عايز أعرف سعر الباقة', timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
  memory.addMessage(message);
  memory.setChatMode(CHAT, 'autopilot');
  const result = await moderator.processInboundMessage(message);
  return { ...result, calls: loop.calls };
}

describe('commercial-claim gate through a real moderator tool loop (#320)', () => {
  const catalog = { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] };

  it('sends a reply that restates the price the catalog tool returned this turn', async () => {
    const result = await runTurn('الباقة الذهبية بـ 5000 جنيه', catalog);

    expect(result.calls()).toBeGreaterThan(1);
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.claimGate?.evidence).toEqual(['catalog_lookup: 5000 EGP']);
    expect(result.decision.claimGate?.unverified).toEqual([]);
  });

  it('drafts a reply with a price the catalog tool never returned', async () => {
    const result = await runTurn('الباقة الذهبية بـ 3000 جنيه', catalog);

    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.claimGate?.unverified).toEqual(['3000 جنيه']);
    expect(result.draftCreated?.claimGate?.unverified).toEqual(['3000 جنيه']);
  });

  it('drafts a discount even when the tool backed the price beside it', async () => {
    const result = await runTurn('الباقة الذهبية بـ 5000 جنيه بخصم 40%', catalog);

    expect(result.decision.action).toBe('draft');
    expect(result.decision.claimGate?.unverified).toEqual(['40%']);
    expect(result.decision.claimGate?.evidence).toEqual(['catalog_lookup: 5000 EGP']);
  });
});

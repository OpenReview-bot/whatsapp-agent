import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesAgent } from '../src/sales/sales-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #318: a sales reply goes out only when every price and discount in it matches the computed offer.
const stores: Array<{ close(): void }> = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

async function turn(reply: string, customerText = 'عايز الباقة الذهبية بس السعر غالي', agentMode: 'autopilot' | 'copilot' = 'autopilot') {
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  stores.push(catalog, pipeline);
  pipeline.saveConfig('default', { enabled: true, maxDiscountPct: 10 });
  catalog.upsertItem('default', { sku: 'PKG-GOLD', name: 'Gold package', category: 'packages', priceCents: 500000, currency: 'EGP', stockCount: 5, benefits: [] });
  const model = llmProviderFromGeminiStub({ generateContent: async () => ({ text: reply }) });
  const agent = new SalesAgent({ model, catalog, pipeline });
  return agent.handleTurn({
    brandId: 'default',
    agentMode,
    message: { id: 'm1', chatId: '201000000001@s.whatsapp.net', sender: 'x', text: customerText, timestamp: Date.now(), isFromMe: false, type: 'text' },
  });
}
const json = (replyText: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ replyText, nextStage: 'closing', recommendedSkus: ['PKG-GOLD'], appliedDiscountPct: 0, needsHumanApproval: false, ...extra });

describe('SalesAgent commercial claim gate (#318)', () => {
  it('holds a reply with an invented price and discount as a draft and names both', async () => {
    const result = await turn(json('تمام يا فندم، الباقة الذهبية ليك بـ 3000 جنيه بس بخصم 40%', { appliedDiscountPct: 40 }));
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('3000 جنيه');
    expect(result.decision.reasoning).toContain('40%');
  });

  it('sends a reply that states only the computed offer', async () => {
    const result = await turn(json('الباقة الذهبية بـ 5000 جنيه وفيها كل المميزات'));
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.replyText).toBe('الباقة الذهبية بـ 5000 جنيه وفيها كل المميزات');
  });

  it('sends the allowed discount and its total when the customer asked for 10%', async () => {
    const result = await turn(json('تمام، بخصم 10% هتبقى بـ 4500 جنيه بدل 5000 جنيه', { appliedDiscountPct: 10 }), 'ممكن خصم 10% على الباقة الذهبية؟');
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('catches Arabic-Indic digits and ٪', async () => {
    const result = await turn(json('عشانك هتبقى بـ ٣٠٠٠ جنيه بخصم ٤٠٪'));
    expect(result.decision.action).toBe('draft');
  });

  it('never sends model text that is not the reply JSON', async () => {
    const result = await turn('الباقة الذهبية بخصم 30% النهاردة بس');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.replyText ?? '').toBe('');
  });

  it('keeps the unverified claims on a copilot draft', async () => {
    const result = await turn(json('الباقة بـ 3000 جنيه'), 'عايز الباقة الذهبية بس السعر غالي', 'copilot');
    expect(result.decision.action).toBe('draft');
    expect(result.decision.reasoning).toContain('3000 جنيه');
  });
});

describe('AgentTurnCoordinator saves held sales replies as drafts (#318)', () => {
  it('stores the draft with the gate reason so the owner can review it', async () => {
    const held = await turn(json('الباقة بـ 3000 جنيه'));
    const saved: Array<{ proposedReply: string; reasoning: string; chatId: string }> = [];
    const coordinator = new AgentTurnCoordinator({
      moderator: { processInboundMessage: async () => { throw new Error('moderator must not run'); } },
      memory: {
        getChat: (id) => ({ id, name: 'c', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: 'autopilot' }),
        saveDraft: (draft) => { saved.push(draft); },
      },
      operator: { resolve: async () => { throw new Error('operator must not run'); } },
      salesAgent: { shouldHandleTurn: () => true, handleTurn: async () => held },
      brandId: 'default',
      enabled: false,
    });
    const message = { id: 'm1', chatId: '201000000001@s.whatsapp.net', sender: 'x', text: 'بكام؟', timestamp: 1, isFromMe: false, type: 'text' as const };
    const result = await coordinator.processInboundMessage(message);
    expect(result.shouldSendImmediately).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.proposedReply).toBe('الباقة بـ 3000 جنيه');
    expect(saved[0]?.reasoning).toContain('3000 جنيه');
    expect(result.draftCreated?.chatId).toBe(message.chatId);
  });

  it('sends nothing and skips the moderator when the held draft cannot be saved', async () => {
    const held = await turn(json('الباقة بـ 3000 جنيه'));
    let moderatorRan = false;
    const coordinator = new AgentTurnCoordinator({
      moderator: { processInboundMessage: async () => { moderatorRan = true; throw new Error('moderator must not run'); } },
      memory: {
        getChat: (id) => ({ id, name: 'c', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: 'autopilot' }),
        saveDraft: () => { throw new Error('SQLITE_BUSY'); },
      },
      operator: { resolve: async () => { throw new Error('operator must not run'); } },
      salesAgent: { shouldHandleTurn: () => true, handleTurn: async () => held },
      brandId: 'default',
      enabled: false,
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await coordinator.processInboundMessage({ id: 'm2', chatId: '201000000001@s.whatsapp.net', sender: 'x', text: 'بكام؟', timestamp: 1, isFromMe: false, type: 'text' });
      expect(result.shouldSendImmediately).toBe(false);
      expect(result.draftCreated).toBeUndefined();
      expect(moderatorRan).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('SalesAgent holds a promise the offer does not back (#320)', () => {
  it('holds a free-delivery promise nothing in the offer supports', async () => {
    const result = await turn(json('الباقة الذهبية بـ 5000 جنيه والشحن مجاني'));
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('مجاني');
  });

  it('sends the offer price when the reply promises nothing', async () => {
    const result = await turn(json('الباقة الذهبية بـ 5000 جنيه'));
    expect(result.decision.action).toBe('reply');
  });
});

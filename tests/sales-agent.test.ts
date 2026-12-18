import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  SalesAgent,
  SalesCatalogStore,
  SalesPipelineStore,
  analyzeSalesSignals,
  extractRequestedDiscountPct
} from '../src/sales';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

function makeMessage(text: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: overrides.id ?? `msg-${Date.now()}`,
    chatId: overrides.chatId ?? '201001234567@s.whatsapp.net',
    sender: overrides.sender ?? '201001234567@s.whatsapp.net',
    text,
    timestamp: overrides.timestamp ?? Date.now(),
    isFromMe: overrides.isFromMe ?? false,
    type: overrides.type ?? 'text'
  };
}

describe('Sales Signal Detector', () => {
  test('detects Arabic price inquiry and transitions discovery -> value_framing', () => {
    const res = analyzeSalesSignals('بكام الباقة الشاملة والتوصيل امتى؟', 'discovery');
    expect(res.isSalesRelevant).toBe(true);
    expect(res.signals).toContain('price_inquiry');
    expect(res.signals).toContain('urgency');
    expect(res.recommendedStage).toBe('value_framing');
    expect(res.tactic).toBe('value_stack_anchor');
  });

  test('detects too_expensive objection and extracts requested discount percentage', () => {
    const text = 'غالي أوي بصراحة، ممكن خصم 25%؟';
    expect(extractRequestedDiscountPct(text)).toBe(25);
    const res = analyzeSalesSignals(text, 'value_framing');
    expect(res.objection).toBe('too_expensive');
    expect(res.recommendedStage).toBe('objection_handling');
    expect(res.tactic).toBe('feel_felt_found_reframe');
  });

  test('detects ready_to_buy and selects assumptive_choice_close', () => {
    const res = analyzeSalesSignals('تمام ممتاز، عايز اطلب دلوقتي', 'value_framing');
    expect(res.signals).toContain('ready_to_buy');
    expect(res.recommendedStage).toBe('closing');
    expect(res.tactic).toBe('assumptive_choice_close');
  });

  test('ignores pure non-sales casual greeting', () => {
    const res = analyzeSalesSignals('صباح الخير يا هندسة عامل ايه', 'discovery');
    expect(res.isSalesRelevant).toBe(false);
    expect(res.signals.length).toBe(0);
  });
});

describe('SalesCatalogStore & Margin Guard', () => {
  test('enforces brand isolation, Arabic search, and deterministic discount cap', () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    catalog.upsertItem('brand-a', {
      sku: 'SKU-PRO',
      name: 'باقة النمو الذكية',
      category: 'subscriptions',
      priceCents: 100_000,
      anchorPriceCents: 140_000,
      currency: 'EGP',
      stockCount: 15,
      benefits: ['رد تلقائي', 'تحليل عملاء']
    });
    catalog.upsertItem('brand-b', {
      sku: 'SKU-PRO',
      name: 'Other Brand Item',
      category: 'other',
      priceCents: 50_000,
      currency: 'USD',
      stockCount: 5,
      benefits: []
    });

    const foundA = catalog.searchItems('brand-a', 'النمو');
    expect(foundA.length).toBe(1);
    expect(foundA[0]?.priceCents).toBe(100_000);

    // Requested 30% discount when max allowed is 10% -> caps at 10% and flags approval
    const offer = catalog.computeBundleOffer('brand-a', ['SKU-PRO'], 30, 10);
    expect(offer.appliedDiscountPct).toBe(10);
    expect(offer.requiresApproval).toBe(true);
    expect(offer.finalTotalCents).toBe(90_000);
    expect(offer.savingsFromAnchorCents).toBe(50_000);
    catalog.close();
  });
});

describe('SalesAgent & Pipeline Integration', () => {
  test('routes discount exceeding cap to draft and schedules follow-up on hesitation', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true, maxDiscountPct: 10, autoFollowUpHours: 12, followUpTemplate: 'sales_followup' });
    catalog.upsertItem('default', {
      sku: 'SKU-AIR',
      name: 'باقة المبيعات الكاملة',
      category: 'packages',
      priceCents: 200_000,
      anchorPriceCents: 250_000,
      currency: 'EGP',
      stockCount: 10,
      benefits: ['تفعيل فوري', 'دعم 24 ساعة']
    });

    const scheduled: Array<{ contactId: string; reason: string }> = [];
    const fakeModel = llmProviderFromGeminiStub({
      generateContent: async () => ({
        text: JSON.stringify({
          replyText: 'فاهمك تماماً، الباقة بتوفرلك فريق كامل بـ 2000 جنيه بس. تحب نبدأ بيها النهارده؟',
          nextStage: 'objection_handling',
          recommendedSkus: ['SKU-AIR'],
          appliedDiscountPct: 10,
          needsHumanApproval: false,
          followUpInHours: 12,
          nextBestAction: 'Follow up with case study'
        })
      })
    });

    const agent = new SalesAgent({
      model: fakeModel,
      catalog,
      pipeline,
      followups: {
        schedule: (input) => {
          scheduled.push({ contactId: input.contactId, reason: input.reason });
          return 'trig-1';
        },
        isOptedOut: () => false
      },
      resolveFollowUpContact: () => ({ contactId: 'directory-contact-1' })
    });

    // Excess discount request -> requires approval -> draft
    const res1 = await agent.handleTurn({
      brandId: 'default',
      agentMode: 'autopilot',
      message: makeMessage('غالي أوي ممكن خصم 25%؟', { id: 'm1' })
    });
    expect(res1.decision.action).toBe('draft');
    expect(res1.shouldSendImmediately).toBe(false);
    expect(res1.deal.discountAppliedPct).toBe(10);

    // Hesitation -> schedules follow-up
    const res2 = await agent.handleTurn({
      brandId: 'default',
      agentMode: 'autopilot',
      message: makeMessage('هفكر وارد عليك بكرة', { id: 'm2' })
    });
    expect(res2.decision.action).toBe('reply');
    expect(res2.shouldSendImmediately).toBe(true);
    expect(scheduled).toEqual([expect.objectContaining({ contactId: 'directory-contact-1' })]);

    const metrics = pipeline.getMetrics('default');
    expect(metrics.totalDeals).toBe(1);
    catalog.close();
    pipeline.close();
  });

  test('AgentTurnCoordinator delegates sales messages to SalesAgent when enabled', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            replyText: 'أهلاً بك! تحب أعرفك على الباقات المتاحة؟',
            nextStage: 'value_framing',
            recommendedSkus: [],
            appliedDiscountPct: 0,
            needsHumanApproval: false
          })
        })
      }),
      catalog,
      pipeline
    });

    let moderatorCalled = false;
    const coordinator = new AgentTurnCoordinator({
      moderator: {
        processInboundMessage: async () => {
          moderatorCalled = true;
          return {
            decision: {
              action: 'reply',
              intent: 'casual_chat',
              replyText: 'fallback',
              reasoning: 'mod',
              confidence: 1,
              simulatedDelayMs: 0
            },
            shouldSendImmediately: true
          };
        }
      },
      memory: { getChat: () => ({ id: 'c1', name: 'Lead', unreadCount: 0, isGroup: false, agentMode: 'autopilot' }) },
      operator: { resolve: async () => ({ status: 'waiting_provider', reply: '', evidence: [], workflowId: 'wf-1' }) },
      salesAgent: agent,
      brandId: 'default',
      enabled: true
    });

    const out = await coordinator.processInboundMessage(makeMessage('بكام المنتج ده؟', { chatId: 'c1', id: 'm-sales' }));
    expect(moderatorCalled).toBe(false);
    expect(out.decision.intent).toBe('sales_value_framing');
    expect(out.shouldSendImmediately).toBe(true);

    const casualOut = await coordinator.processInboundMessage(makeMessage('مساء الخير يا صاحبي', { chatId: 'c2', id: 'm-casual' }));
    expect(moderatorCalled).toBe(true);
    expect(casualOut.decision.replyText).toBe('fallback');

    catalog.close();
    pipeline.close();
  });

  test('Capabilities API registers sales tools and protects /api/brands/:brandId/sales/* routes', async () => {
    const fakeModel = llmProviderFromGeminiStub({
      generateContent: async () => ({
        text: JSON.stringify({
          replyText: 'تحت أمرك! السعر 300 جنيه.',
          nextStage: 'value_framing',
          recommendedSkus: ['SKU-1'],
          appliedDiscountPct: 0
        })
      })
    });
    const caps = createCapabilities(':memory:', fakeModel);
    const registeredTools = caps.registry.list('default').map((t) => t.name);
    expect(registeredTools).toContain('sales.catalog_search');
    expect(registeredTools).toContain('sales.calculate_offer');
    expect(registeredTools).toContain('sales.log_deal_stage');
    expect(registeredTools).toContain('sales.schedule_followup');

    const app = new Hono();
    const ownerToken = ['owner', 'secret', 'token'].join('-');
    registerCapabilityRoutes(app, caps, ownerToken);

    const unauth = await app.request('/api/brands/default/sales/config');
    expect(unauth.status).toBe(401);

    const authHeaders = { 'x-agent-owner-token': ownerToken, 'content-type': 'application/json' };
    const saveCfg = await app.request('/api/brands/default/sales/config', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ enabled: true, maxDiscountPct: 15 })
    });
    expect(saveCfg.status).toBe(200);

    const addSku = await app.request('/api/brands/default/sales/catalog', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sku: 'SKU-1',
        name: 'باقة البداية',
        category: 'starter',
        priceCents: 30_000,
        stockCount: 5,
        benefits: ['شحن سريع']
      })
    });
    expect(addSku.status).toBe(201);

    const sim = await app.request('/api/brands/default/sales/simulate', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'بكام باقة البداية؟' })
    });
    expect(sim.status).toBe(200);
    const simRaw: unknown = await sim.json();
    const simSerialized = JSON.stringify(simRaw);
    expect(simSerialized).toContain('price_inquiry');
    expect(simSerialized).toContain('300');

    caps.close();
  });
});

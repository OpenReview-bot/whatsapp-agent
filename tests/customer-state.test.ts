import { describe, expect, it } from 'bun:test';
import {
  applyFloor, describeState, pragmaticIntentOf, stateOf, trajectoryFloor, trajectoryOf, type CustomerTurnState,
} from '../src/sales/customer-state';

const state = (affect: CustomerTurnState['affect'], intensity: 0 | 1 | 2, at = 0): CustomerTurnState =>
  ({ at, affect, intensity, evidence: [] });

describe('#294 the customer state across turns', () => {
  it('reads one turn from its own text, with the cues that produced it', () => {
    const angry = stateOf('غالي اوي ومش هشتري', 1);
    expect(angry.affect).toBe('negative');
    expect(angry.intensity).toBeGreaterThan(0);
    expect(angry.evidence.length).toBeGreaterThan(0);

    const keen = stateOf('عايز اشتري، ابعتهولي', 2);
    expect(keen.affect).toBe('positive');

    const flat = stateOf('الطقس حلو النهاردة', 3);
    expect(flat.affect).toBe('neutral');
    expect(flat.intensity).toBe(0);
  });

  it('keeps the order, which is the whole point: angry then calm is not calm then angry', () => {
    const cooling = [state('positive', 1), state('negative', 1), state('negative', 2)];
    const escalating = [state('neutral', 0), state('negative', 1), state('negative', 2)];
    expect(trajectoryOf(cooling)).toBe('escalating');
    expect(trajectoryOf(escalating)).toBe('escalating');
    expect(trajectoryOf([state('negative', 2), state('negative', 1)])).toBe('cooling');
    expect(trajectoryOf([state('negative', 2), state('positive', 1)])).toBe('recovering');
    expect(trajectoryOf([state('positive', 1), state('positive', 2)])).toBe('warming');
    expect(trajectoryOf([state('neutral', 0)])).toBe('stable');
  });

  it('makes a price objection while the customer cools a draft, and an escalating complaint a human turn', () => {
    expect(trajectoryFloor('price_objection', 'cooling')).toBe('draft');
    expect(trajectoryFloor('price_objection', 'escalating')).toBe('draft');
    expect(trajectoryFloor('complaint', 'escalating')).toBe('human');
    expect(trajectoryFloor('purchase_intent', 'warming')).toBe('reply');
    expect(trajectoryFloor('other', 'escalating')).toBe('reply');
  });

  it('can only make the action more conservative, never less', () => {
    expect(applyFloor('reply', 'reply')).toBe('reply');
    expect(applyFloor('reply', 'draft')).toBe('draft');
    expect(applyFloor('reply', 'human')).toBe('human');
    expect(applyFloor('draft', 'reply')).toBe('draft');
    expect(applyFloor('draft', 'human')).toBe('human');
    expect(applyFloor('human', 'reply')).toBe('human');
    expect(applyFloor('ignore', 'human')).toBe('ignore');
  });

  it('describes the state in two lines without quoting the customer', () => {
    const states = [state('negative', 1), { ...state('negative', 2), evidence: ['price_objection'] }];
    const text = describeState(states, 'cooling');
    expect(text).toContain('negative');
    expect(text).toContain('cooling');
    expect(text?.split('\n')).toHaveLength(2);
    expect(describeState([state('neutral', 0)], 'stable')).toBeNull();
  });
});

describe('#294 the sales turn path respects the floor', () => {
  it('names the commerce intent from the signals the agent already detected', () => {
    expect(pragmaticIntentOf({ objection: 'too_expensive', signals: [], recommendedStage: 'objection_handling' })).toBe('price_objection');
    expect(pragmaticIntentOf({ objection: 'trust_concern', signals: [], recommendedStage: 'objection_handling' })).toBe('complaint');
    expect(pragmaticIntentOf({ objection: 'need_to_think', signals: [], recommendedStage: 'discovery' })).toBe('soft_exit');
    expect(pragmaticIntentOf({ signals: ['ready_to_buy'], recommendedStage: 'closing' })).toBe('purchase_intent');
    expect(pragmaticIntentOf({ signals: [], recommendedStage: 'lost' })).toBe('soft_exit');
    expect(pragmaticIntentOf({ signals: ['asked_price'], recommendedStage: 'discovery' })).toBe('other');
  });
});

describe('#294 the sales agent holds a cooling conversation', () => {
  const reply = JSON.stringify({
    replyText: 'تمام يا فندم، الباقة الذهبية 5000 جنيه.', nextStage: 'objection_handling',
    recommendedSkus: ['PKG-GOLD'], appliedDiscountPct: 0, needsHumanApproval: false,
  });

  async function turn(options: {
    floor: boolean;
    prior: Array<{ text: string; at: number }>;
    customerText?: string;
  }) {
    const { SalesAgent } = await import('../src/sales/sales-agent');
    const { SalesCatalogStore } = await import('../src/sales/catalog-store');
    const { SalesPipelineStore } = await import('../src/sales/pipeline-store');
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true, maxDiscountPct: 10 });
    catalog.upsertItem('default', { sku: 'PKG-GOLD', name: 'Gold package', category: 'packages', priceCents: 500000, currency: 'EGP', stockCount: 5, benefits: [] });
    const agent = new SalesAgent({
      model: { generateContent: async () => ({ text: reply }) },
      catalog,
      pipeline,
      customerTurns: () => options.prior,
      customerStateFloor: options.floor,
    });
    try {
      return await agent.handleTurn({
        brandId: 'default',
        agentMode: 'autopilot',
        message: {
          id: 'm1', chatId: '201000000001@s.whatsapp.net', sender: 'x',
          text: options.customerText ?? 'غالي اوي ومش هشتري', timestamp: 5_000, isFromMe: false, type: 'text',
        },
      });
    } finally {
      catalog.close();
      pipeline.close();
    }
  }

  it('holds a price objection as a draft while the customer is cooling', async () => {
    // The same objection three turns running, not getting worse: cooling, not escalating.
    const result = await turn({ floor: true, prior: [{ text: 'غالي اوي', at: 1_000 }, { text: 'غالي اوي', at: 3_000 }], customerText: 'غالي اوي' });
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('cooling');
  });

  it('leaves the turn exactly as it was when the floor is off, which is the default', async () => {
    const result = await turn({ floor: false, prior: [{ text: 'غالي اوي', at: 1_000 }, { text: 'غالي اوي', at: 3_000 }] });
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('escalates when the customer gets worse than the turn before', async () => {
    const result = await turn({ floor: true, prior: [{ text: 'غالي اوي', at: 1_000 }, { text: 'مش هشتري خلاص', at: 3_000 }] });
    expect(result.decision.action).toBe('draft');
    expect(result.decision.reasoning).toContain('escalating');
  });

  it('sends a price objection as a reply while the customer is warming', async () => {
    const result = await turn({ floor: true, prior: [{ text: 'غالي اوي ومش هشتري', at: 1_000 }], customerText: 'عايز اشتري، ابعتهولي' });
    expect(result.decision.action).toBe('reply');
  });
});

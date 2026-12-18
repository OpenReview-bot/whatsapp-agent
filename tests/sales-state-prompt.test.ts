import { describe, expect, it } from 'bun:test';
import { SalesAgent } from '../src/sales/sales-agent';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { describeReading, readingOf, stateOf } from '../src/sales/customer-state';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const reply = JSON.stringify({
  replyText: 'تمام يا فندم، الباقة الذهبية 5000 جنيه.', nextStage: 'objection_handling',
  recommendedSkus: ['PKG-GOLD'], appliedDiscountPct: 0, needsHumanApproval: false,
});

async function turn(options: {
  floor: boolean;
  prior: Array<{ id: string; text: string; at: number }>;
  customerText?: string;
  historyError?: boolean;
}) {
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  pipeline.saveConfig('default', { enabled: true, maxDiscountPct: 10 });
  catalog.upsertItem('default', { sku: 'PKG-GOLD', name: 'Gold package', category: 'packages', priceCents: 500000, currency: 'EGP', stockCount: 5, benefits: [] });
  const prompts: string[] = [];
  let historyReads = 0;
  const agent = new SalesAgent({
    model: llmProviderFromGeminiStub({
      generateContent: async (contents) => {
        prompts.push(contents.map((c) => c.parts.map((p) => p.text ?? '').join('')).join('\n'));
        return { text: reply };
      },
    }),
    catalog,
    pipeline,
    customerTurns: () => {
      historyReads += 1;
      if (options.historyError) throw new Error('History Unavailable');
      return options.prior;
    },
    customerStateFloor: options.floor,
  });
  try {
    const result = await agent.handleTurn({
      brandId: 'default',
      agentMode: 'autopilot',
      message: {
        id: 'm-now', chatId: '201000000001@s.whatsapp.net', sender: 'x',
        text: options.customerText ?? 'غالي اوي', timestamp: 5_000, isFromMe: false, type: 'text',
      },
    });
    return { result, prompt: prompts.join('\n'), historyReads };
  } finally {
    catalog.close();
    pipeline.close();
  }
}

describe('#294 the reading reaches the reply, not only the hold', () => {
  const coolingPrior = [
    { id: 'a', text: 'غالي اوي', at: 1_000 },
    { id: 'b', text: 'غالي اوي', at: 3_000 },
  ];

  it('puts the two-line reading in the prompt when the floor is on', async () => {
    const { prompt } = await turn({ floor: true, prior: coolingPrior });
    expect(prompt).toContain('حالة العميل الآن');
    expect(prompt).toContain('cooling');
  });

  it('says nothing about the customer state when the floor is off, which is the default', async () => {
    const { prompt, result, historyReads } = await turn({ floor: false, prior: coolingPrior, historyError: true });
    expect(prompt).not.toContain('حالة العميل الآن');
    expect(historyReads).toBe(0);
    expect(result.decision.action).toBe('reply');
  });

  it('reads the same way in the prompt and in the hold decision', async () => {
    const { result, prompt, historyReads } = await turn({ floor: true, prior: coolingPrior });
    expect(historyReads).toBe(1);
    expect(prompt).toContain('cooling');
    expect(result.decision.reasoning).toContain('cooling');
    expect(result.decision.action).toBe('draft');
  });

  it('does not report an older objection as the current turn state', async () => {
    const { prompt } = await turn({ floor: true, prior: coolingPrior, customerText: 'الطقس حلو' });
    expect(prompt).toContain('حالة العميل الآن: neutral');
    expect(prompt).not.toContain('حالة العميل الآن: negative');
  });

  it('keeps review required and adds no reading when history is unavailable', async () => {
    const { prompt, result, historyReads } = await turn({ floor: true, prior: coolingPrior, historyError: true });
    expect(historyReads).toBe(1);
    expect(prompt).not.toContain('حالة العميل الآن');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('keeps the summary free of the customer own words', () => {
    const reading = readingOf(coolingPrior, { id: 'now', text: 'غالي اوي', at: 5_000 });
    expect(reading.summary).toContain('cooling');
    expect(reading.summary).not.toContain('غالي');
    expect(describeReading([stateOf('الطقس حلو', 1)], 'stable')).toBeNull();
  });
});

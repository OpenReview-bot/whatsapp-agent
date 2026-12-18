import { afterEach, describe, expect, test } from 'bun:test';
import { ActionJournal, ToolRegistry } from '../../src/agent/tools';
import { FollowUpStore } from '../../src/agent/follow-ups';
import { registerSalesTools } from '../../src/sales/sales-tools';
import { SalesCatalogStore } from '../../src/sales/catalog-store';
import { SalesPipelineStore } from '../../src/sales/pipeline-store';

// #262: the sales tools are how the model reads a catalog and writes a deal stage. Their validation
// is the only thing between a malformed model call and a wrong price or a wrong stage, and their
// execute paths were untested. The stores are real, so the assertions are about what gets written.

const BRAND = 'shop_1';
const CHAT = '201001112223@s.whatsapp.net';
const journals: ActionJournal[] = [];
const catalogStores: SalesCatalogStore[] = [];
const pipelineStores: SalesPipelineStore[] = [];
const followupStores: FollowUpStore[] = [];
afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const store of catalogStores.splice(0)) store.close();
  for (const store of pipelineStores.splice(0)) store.close();
  for (const store of followupStores.splice(0)) store.close();
});

interface Harness {
  registry: ToolRegistry;
  pipeline: SalesPipelineStore;
  catalogCalls: Array<{ skus: string[]; discount: number; max: number }>;
  searchCalls: Array<{ query: string; limit: number | undefined }>;
}

function harness(options: { withFollowUps?: boolean; contact?: string } = {}): Harness {
  const journal = new ActionJournal({ dbPath: ':memory:' });
  journals.push(journal);
  const registry = new ToolRegistry(journal);
  const catalogCalls: Harness['catalogCalls'] = [];
  const searchCalls: Harness['searchCalls'] = [];

  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  catalogStores.push(catalog);
  pipelineStores.push(pipeline);

  const search = catalog.searchItems.bind(catalog);
  catalog.searchItems = (brandId: string, query: string, limit?: number) => {
    searchCalls.push({ query, limit });
    return search(brandId, query, limit);
  };
  const offer = catalog.computeBundleOffer.bind(catalog);
  catalog.computeBundleOffer = (brandId: string, skus: string[], discount: number, max: number) => {
    catalogCalls.push({ skus, discount, max });
    return offer(brandId, skus, discount, max);
  };

  const followupStore = options.withFollowUps ? new FollowUpStore({ dbPath: ':memory:' }) : undefined;
  if (followupStore) followupStores.push(followupStore);

  registerSalesTools({
    registry,
    brandId: BRAND,
    catalog,
    pipeline,
    ...(followupStore
      ? {
          followups: followupStore,
          resolveFollowUpContact: () => ({ contactId: 'contact-1' }),
          workflowContact: () => options.contact
        }
      : {})
  });

  return { registry, pipeline, catalogCalls, searchCalls };
}

function run(h: Harness, toolName: string, input: unknown, key = 'test-key') {
  return h.registry.run({ brandId: BRAND, toolName, workflowId: 'w1', idempotencyKey: key, input });
}

describe('sales.catalog_search (#262)', () => {
  test('passes the query through and defaults the limit to five', async () => {
    const h = harness();
    const result = await run(h, 'sales.catalog_search', { query: 'lamp' });
    expect(result.status).toBe('confirmed');
    expect(h.searchCalls).toEqual([{ query: 'lamp', limit: 5 }]);
  });

  test('refuses a query that is missing, too long or a limit out of range', async () => {
    const h = harness();
    const bad = [
      {},
      { query: 'x'.repeat(201) },
      { query: 'lamp', limit: 0 },
      { query: 'lamp', limit: 21 },
      { query: 'lamp', limit: 1.5 }
    ];
    for (const input of bad) {
      expect(run(h, 'sales.catalog_search', input)).rejects.toThrow(/Invalid tool (manifest )?arguments/);
    }
  });
});

describe('sales.calculate_offer (#262)', () => {
  test('uses the requested discount and the brand ceiling', async () => {
    const h = harness();
    const result = await run(h, 'sales.calculate_offer', { skus: ['sku-1', 'sku-2'], requestedDiscountPct: 10 });
    expect(result.status).toBe('confirmed');
    expect(h.catalogCalls).toEqual([{ skus: ['sku-1', 'sku-2'], discount: 10, max: 10 }]);
  });

  test('treats a missing discount as zero and refuses the impossible ones', async () => {
    const h = harness();
    await run(h, 'sales.calculate_offer', { skus: ['sku-1'] });
    expect(h.catalogCalls[0]).toEqual({ skus: ['sku-1'], discount: 0, max: 10 });

    const bad = [
      { skus: [] },
      { skus: [''] },
      { skus: ['x'.repeat(65)] },
      { skus: Array.from({ length: 21 }, (_, i) => `sku-${i}`) },
      { skus: ['sku-1'], requestedDiscountPct: 91 },
      { skus: ['sku-1'], requestedDiscountPct: -1 }
    ];
    for (const input of bad) {
      expect(run(h, 'sales.calculate_offer', input)).rejects.toThrow(/Invalid tool (manifest )?arguments/);
    }
  });
});

describe('sales.log_deal_stage (#262)', () => {
  test('writes the stage, score and next action the turn reported', async () => {
    const h = harness();
    // #460: stages follow a fixed graph, so a deal starts at discovery and then moves on.
    const opened = await run(h, 'sales.log_deal_stage', {
      chatId: CHAT,
      stage: 'discovery',
      intentScore: 20,
      nextBestAction: 'ask what they need it for'
    });
    expect(opened.status).toBe('confirmed');

    const result = await run(h, 'sales.log_deal_stage', {
      chatId: CHAT,
      stage: 'value_framing',
      intentScore: 80,
      nextBestAction: 'send the quote',
      recommendedSkus: ['sku-1'],
      quotedTotalCents: 2500
    }, 'test-key-2');
    expect(result.status).toBe('confirmed');

    const deal = h.pipeline.getDeal(BRAND, CHAT);
    expect(deal).toMatchObject({
      stage: 'value_framing',
      intentScore: 80,
      nextBestAction: 'send the quote',
      recommendedSkus: ['sku-1'],
      quotedTotalCents: 2500
    });
  });

  test('refuses a stage, score or text the pipeline cannot store', async () => {
    const h = harness();
    const base = { chatId: CHAT, stage: 'closing', intentScore: 80, nextBestAction: 'send the quote' };
    const bad = [
      { ...base, stage: 'nowhere' },
      { ...base, intentScore: 101 },
      { ...base, intentScore: -1 },
      { ...base, nextBestAction: 'x'.repeat(301) },
      { ...base, chatId: '' },
      { ...base, quotedTotalCents: -5 },
      { ...base, recommendedSkus: [1] }
    ];
    for (const input of bad) {
      expect(run(h, 'sales.log_deal_stage', input)).rejects.toThrow(/Invalid tool (manifest )?arguments/);
    }
  });
});

describe('sales.schedule_followup (#262)', () => {
  test('is only registered when a follow-up store exists', () => {
    expect(harness().registry.list(BRAND).map((tool) => tool.name)).not.toContain('sales.schedule_followup');
    expect(harness({ withFollowUps: true }).registry.list(BRAND).map((tool) => tool.name)).toContain('sales.schedule_followup');
  });

  test('refuses to schedule without a known contact, and refuses a bad delay', async () => {
    const h = harness({ withFollowUps: true, contact: undefined });
    expect(await run(h, 'sales.schedule_followup', { reason: 'asked for time', delayHours: 4 })).toMatchObject({
      status: 'confirmed',
      output: { scheduled: false, reason: 'unknown_contact' }
    });
    const bad = [
      { reason: 'asked for time', delayHours: 0 },
      { reason: 'asked for time', delayHours: 169 },
      { reason: '  ', delayHours: 4 }
    ];
    for (const input of bad) {
      expect(run(h, 'sales.schedule_followup', input)).rejects.toThrow(/Invalid tool (manifest )?arguments/);
    }
  });
});

import { describe, expect, it } from 'bun:test';
import {
  CAPTURE_TTL_MS,
  MAX_MISSES,
  advanceCapture,
  captureExpired,
  detectOrderIntent,
  isExactYes,
  parseQuantity,
  startCapture,
  type CaptureCatalog,
  type CaptureState,
  type CaptureStepResult,
} from '../src/sales/chat-order-capture';
import type { CatalogItem } from '../src/sales/types';

const item = (sku: string, name: string, priceCents: number, stockCount = 5): CatalogItem =>
  ({ sku, name, category: 'bags', priceCents, currency: 'EGP', stockCount, benefits: [] });

function catalogOf(...items: CatalogItem[]): CaptureCatalog & { rows: Map<string, CatalogItem> } {
  const rows = new Map(items.map((row) => [row.sku, row]));
  return {
    rows,
    search: (text) => [...rows.values()].filter((row) => text.toLowerCase().includes(row.name.split(' ')[0]?.toLowerCase() ?? '')),
    get: (sku) => rows.get(sku),
  };
}

function live(result: CaptureStepResult | null): CaptureState {
  if (!result?.state) throw new Error(`expected a live capture, got: ${result?.reply ?? 'null'}`);
  return result.state;
}

describe('in-chat order capture (#945)', () => {
  it('reads order requests and leaves status, tracking and cancelling to their own lanes', () => {
    expect(detectOrderIntent('عايز اطلب شنطة جلد')).toBe(true);
    expect(detectOrderIntent('ممكن أطلب اتنين؟')).toBe(true);
    expect(detectOrderIntent('I want to order the leather bag')).toBe(true);
    expect(detectOrderIntent('فين الطلب بتاعي')).toBe(false);
    expect(detectOrderIntent('عايز الغي الطلب')).toBe(false);
    expect(detectOrderIntent('where is my order')).toBe(false);
    expect(detectOrderIntent('السعر كام؟')).toBe(false);
  });

  it('parses quantities in digits and words, and refuses ambiguous or out-of-range ones', () => {
    expect(parseQuantity('3')).toBe(3);
    expect(parseQuantity('٣ لو سمحت')).toBe(3);
    expect(parseQuantity('اتنين')).toBe(2);
    expect(parseQuantity('two please')).toBe(2);
    expect(parseQuantity('2 or 3')).toBeUndefined();
    expect(parseQuantity('0')).toBeUndefined();
    expect(parseQuantity('500')).toBeUndefined();
    expect(parseQuantity('شوية')).toBeUndefined();
  });

  it('takes only a whole-message yes as a confirmation', () => {
    expect(isExactYes('أيوه')).toBe(true);
    expect(isExactYes('تمام!')).toBe(true);
    expect(isExactYes('yes')).toBe(true);
    expect(isExactYes('yes but make it red')).toBe(false);
    expect(isExactYes('ايوه بس غير اللون')).toBe(false);
  });

  it('walks item, quantity, priced summary, yes, name and address to one cash-on-delivery order', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000));
    let state = live(startCapture('I want to order the leather bag', 1_000, catalog, 'en'));
    expect(state.step).toBe('quantity');
    const summary = advanceCapture(state, '2', 2_000, catalog, 'en');
    expect(summary.reply).toContain('2 × Leather bag = 900.00 EGP, cash on delivery');
    state = live(summary);
    state = live(advanceCapture(state, 'yes', 3_000, catalog, 'en'));
    expect(state.step).toBe('name');
    state = live(advanceCapture(state, 'Mona Adel', 4_000, catalog, 'en'));
    const done = advanceCapture(state, 'Nasr City, Abbas El Akkad St, building 12, flat 4', 5_000, catalog, 'en');
    expect(done.state).toBeNull();
    expect(done.order).toEqual({
      sku: 'BAG-1', itemName: 'Leather bag', quantity: 2, unitCents: 45_000, totalCents: 90_000, currency: 'EGP',
      customerName: 'Mona Adel', address: 'Nasr City, Abbas El Akkad St, building 12, flat 4',
    });
    expect(done.reply).not.toMatch(/tomorrow|today|\d+\s*days?/i);
  });

  it('jumps to the summary when the request already names a quantity, in Arabic', () => {
    const catalog = catalogOf(item('BAG-1', 'شنطة جلد', 45_000));
    const started = startCapture('عايز اطلب ٢ شنطة جلد', 1_000, catalog, 'ar-EG');
    expect(live(started).step).toBe('confirm');
    expect(started?.reply).toContain('900.00 EGP');
    expect(started?.reply).toContain('كاش عند الاستلام');
  });

  it('asks which item when several match, and accepts the number', () => {
    const catalog = catalogOf(item('BAG-1', 'bag small', 30_000), item('BAG-2', 'bag large', 50_000));
    const started = startCapture('I want to order a bag', 1_000, catalog, 'en');
    expect(live(started).step).toBe('item');
    expect(started?.reply).toContain('1. bag small (300.00 EGP)');
    const picked = live(advanceCapture(live(started), '2', 2_000, catalog, 'en'));
    expect(picked).toMatchObject({ step: 'quantity', sku: 'BAG-2', startedAt: 1_000 });
  });

  it('refuses an out-of-stock item before any confirmation, and again if stock runs out before the yes', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000, 0));
    const refused = startCapture('I want to order the leather bag', 1_000, catalog, 'en');
    expect(refused?.state).toBeNull();
    expect(refused?.reply).toContain('out of stock');

    const live2 = catalogOf(item('BAG-1', 'Leather bag', 45_000, 1));
    const state = live(startCapture('I want to order 1 leather bag', 1_000, live2, 'en'));
    live2.rows.set('BAG-1', item('BAG-1', 'Leather bag', 45_000, 0));
    const after = advanceCapture(state, 'yes', 2_000, live2, 'en');
    expect(after.state).toBeNull();
    expect(after.order).toBeUndefined();
  });

  it('shows a new summary instead of confirming an old price', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000));
    const state = live(startCapture('I want to order 1 leather bag', 1_000, catalog, 'en'));
    catalog.rows.set('BAG-1', item('BAG-1', 'Leather bag', 47_000));
    const repriced = advanceCapture(state, 'yes', 2_000, catalog, 'en');
    expect(live(repriced).step).toBe('confirm');
    expect(repriced.reply).toContain('470.00 EGP');
    expect(live(advanceCapture(live(repriced), 'yes', 3_000, catalog, 'en')).step).toBe('name');
  });

  it('ends on a no or a stop word, and after repeated unreadable replies', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000));
    const state = live(startCapture('I want to order 1 leather bag', 1_000, catalog, 'en'));
    expect(advanceCapture(state, 'no', 2_000, catalog, 'en').state).toBeNull();
    expect(advanceCapture(state, 'خلاص مش عايز', 2_000, catalog, 'ar-EG').state).toBeNull();

    let asking = live(startCapture('I want to order the leather bag', 1_000, catalog, 'en'));
    for (let turn = 1; turn < MAX_MISSES; turn += 1) asking = live(advanceCapture(asking, 'hmm', 1_000 + turn, catalog, 'en'));
    expect(advanceCapture(asking, 'hmm', 9_000, catalog, 'en').state).toBeNull();
  });

  it('expires a capture left idle past the time limit', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000));
    const state = live(startCapture('I want to order the leather bag', 1_000, catalog, 'en'));
    expect(captureExpired(state, 1_000 + CAPTURE_TTL_MS)).toBe(false);
    expect(captureExpired(state, 1_001 + CAPTURE_TTL_MS)).toBe(true);
  });

  it('returns nothing to start when no catalog item fits the request', () => {
    expect(startCapture('I want to order a car', 1_000, catalogOf(item('BAG-1', 'Leather bag', 45_000)), 'en')).toBeNull();
  });

  it('reads refusals as no order, in Arabic and English', () => {
    expect(detectOrderIntent("I don't want to order the leather bag")).toBe(false);
    expect(detectOrderIntent('مش عايز اطلب شنطة')).toBe(false);
    expect(detectOrderIntent('عايز اطلب شنطة')).toBe(true);
  });

  it('refuses signed, fractional and compound quantities instead of keeping a part of them', () => {
    for (const text of ['-2', '2.2', '١٫١', 'twenty one', 'خمسة وعشرين', 'مية', 'خمسة وعشرون', 'احد عشر', 'اثنا عشر', 'مائة']) expect(parseQuantity(text)).toBeUndefined();
    expect(parseQuantity('2')).toBe(2);
    expect(parseQuantity('خمسة')).toBe(5);
  });

  it('trims a long run of punctuation in linear time', () => {
    const started = performance.now();
    expect(isExactYes(`${'!'.repeat(50_000)}x`)).toBe(false);
    expect(isExactYes('!yes!')).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('never reads a number inside the item name as the quantity', () => {
    const catalog = catalogOf(item('M2', 'Model 2 bag', 30_000));
    catalog.search = () => [...catalog.rows.values()];
    expect(live(startCapture('I want to order the Model 2 bag', 1_000, catalog, 'en')).step).toBe('quantity');
  });

  it('picks an exact name over a list number inside it, and the longest name that holds the others', () => {
    const catalog = catalogOf(item('B2', 'Bag 2', 30_000), item('BL', 'Bag large', 50_000), item('B', 'Bag', 20_000));
    const picking: CaptureState = { step: 'item', candidates: ['BL', 'B2'], misses: 0, startedAt: 1, updatedAt: 1 };
    expect(live(advanceCapture(picking, 'Bag 2', 2, catalog, 'en')).sku).toBe('B2');
    const plain: CaptureState = { ...picking, candidates: ['B', 'BL'] };
    expect(live(advanceCapture(plain, 'Bag large', 2, catalog, 'en')).sku).toBe('BL');
    expect(live(advanceCapture(plain, '2', 2, catalog, 'en')).sku).toBe('BL');
  });

  it('accepts only the price and currency of the last summary shown, and keeps them in the order', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 47_000));
    let state = live(startCapture('I want to order 1 leather bag', 1_000, catalog, 'en'));
    catalog.rows.set('BAG-1', item('BAG-1', 'Leather bag', 45_000));
    state = live(advanceCapture(state, 'hmm', 2_000, catalog, 'en'));
    expect(state.quotedUnitCents).toBe(45_000);
    catalog.rows.set('BAG-1', { ...item('BAG-1', 'Leather bag', 45_000), currency: 'USD' });
    const recheck = advanceCapture(state, 'yes', 3_000, catalog, 'en');
    expect(live(recheck).step).toBe('confirm');
    expect(recheck.reply).toContain('450.00 USD');
    state = live(advanceCapture(live(recheck), 'yes', 4_000, catalog, 'en'));
    catalog.rows.set('BAG-1', item('BAG-1', 'Leather bag', 99_000));
    state = live(advanceCapture(state, 'Mona Adel', 5_000, catalog, 'en'));
    const done = advanceCapture(state, 'Nasr City, Abbas El Akkad St, building 12', 6_000, catalog, 'en');
    expect(done.order).toMatchObject({ unitCents: 45_000, currency: 'USD', totalCents: 45_000 });
  });

  it('ends on a plain no at every step, so "no" is never taken as a name', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000));
    const naming: CaptureState = { step: 'name', sku: 'BAG-1', quantity: 1, quotedUnitCents: 45_000, quotedCurrency: 'EGP', misses: 0, startedAt: 1, updatedAt: 1 };
    for (const step of ['quantity', 'name', 'address'] as const) {
      expect(advanceCapture({ ...naming, step }, 'no', 2, catalog, 'en').state).toBeNull();
    }
  });
});

describe('chat order capture never takes more than is in stock (#1130)', () => {
  const START = 'I want to order the leather bag';

  it('a request for more than is on hand asks for a smaller number with the exact count, and goes on', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000, 2));
    const started = startCapture('I want to order 5 leather bag', 1_000, catalog, 'en');
    expect(live(started)).toMatchObject({ step: 'quantity', startedAt: 1_000 });
    expect(started?.reply).toContain('Only 2 of Leather bag are available right now');
    const summary = live(advanceCapture(live(started), '2', 2_000, catalog, 'en'));
    expect(summary).toMatchObject({ step: 'confirm', quantity: 2 });
  });

  it('the quantity step names the count on hand, in Arabic, and repeated asks for too many end the capture', () => {
    const catalog = catalogOf(item('BAG-1', 'شنطة جلد', 45_000, 3));
    let state = live(startCapture('عايز اطلب شنطة جلد', 1_000, catalog, 'ar-EG'));
    const asked = advanceCapture(state, '7', 2_000, catalog, 'ar-EG');
    expect(asked.reply).toContain('المتاح من شنطة جلد دلوقتي 3 بس');
    state = live(asked);
    expect(state.step).toBe('quantity');
    let last: CaptureStepResult = asked;
    for (let turn = 0; turn < MAX_MISSES; turn += 1) {
      last = advanceCapture(live(last), '7', 3_000 + turn, catalog, 'ar-EG');
      if (!last.state) break;
    }
    expect(last.state).toBeNull();
    expect(last.order).toBeUndefined();
  });

  it('stock that drops between the summary and the yes sends the customer back to the quantity', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000, 5));
    const state = live(startCapture('I want to order 4 leather bag', 1_000, catalog, 'en'));
    catalog.rows.set('BAG-1', item('BAG-1', 'Leather bag', 45_000, 3));
    const after = advanceCapture(state, 'yes', 2_000, catalog, 'en');
    expect(live(after).step).toBe('quantity');
    expect(after.reply).toContain('Only 3 of Leather bag');
  });

  it('stock that drops before the address is checked again, and nothing is recorded', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000, 5));
    let state = live(startCapture(START, 1_000, catalog, 'en'));
    state = live(advanceCapture(state, '4', 2_000, catalog, 'en'));
    state = live(advanceCapture(state, 'yes', 3_000, catalog, 'en'));
    state = live(advanceCapture(state, 'Mona Adel', 4_000, catalog, 'en'));
    catalog.rows.set('BAG-1', item('BAG-1', 'Leather bag', 45_000, 1));
    const fewer = advanceCapture(state, 'Nasr City, Abbas El Akkad St, building 12, flat 4', 5_000, catalog, 'en');
    expect(fewer.order).toBeUndefined();
    expect(live(fewer)).toMatchObject({ step: 'quantity', startedAt: 1_000 });
    expect(fewer.reply).toContain('Only 1 Leather bag is available right now');
    catalog.rows.set('BAG-1', item('BAG-1', 'Leather bag', 45_000, 0));
    const gone = advanceCapture(state, 'Nasr City, Abbas El Akkad St, building 12, flat 4', 5_000, catalog, 'en');
    expect(gone.order).toBeUndefined();
    expect(gone.state).toBeNull();
    expect(gone.reply).toContain('out of stock');
  });

  it('an order within stock is recorded as before', () => {
    const catalog = catalogOf(item('BAG-1', 'Leather bag', 45_000, 2));
    let state = live(startCapture('I want to order 2 leather bag', 1_000, catalog, 'en'));
    state = live(advanceCapture(state, 'yes', 2_000, catalog, 'en'));
    state = live(advanceCapture(state, 'Mona Adel', 3_000, catalog, 'en'));
    const done = advanceCapture(state, 'Nasr City, Abbas El Akkad St, building 12, flat 4', 4_000, catalog, 'en');
    expect(done.order?.quantity).toBe(2);
  });
});

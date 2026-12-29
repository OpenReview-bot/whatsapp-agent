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
});

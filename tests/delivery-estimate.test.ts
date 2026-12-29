import { describe, expect, it } from 'bun:test';
import { estimatedDelivery, parseDeliveryEstimate } from '../src/sales/delivery-estimate';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { InvalidSalesConfigError } from '../src/sales/pipeline-rows';

const DAY = 24 * 60 * 60 * 1000;

describe('owner delivery estimate window (#943)', () => {
  it('computes the window from the order date, also when both ends are the same day', () => {
    const createdAt = Date.UTC(2026, 11, 1);
    expect(estimatedDelivery({ status: 'paid', createdAt }, { minDays: 2, maxDays: 4 }))
      .toEqual({ earliest: createdAt + 2 * DAY, latest: createdAt + 4 * DAY, isEstimate: true });
    expect(estimatedDelivery({ status: 'shipped', createdAt }, { minDays: 3, maxDays: 3 }))
      .toEqual({ earliest: createdAt + 3 * DAY, latest: createdAt + 3 * DAY, isEstimate: true });
  });

  it('gives no estimate without a window or once the order is over', () => {
    const createdAt = Date.UTC(2026, 11, 1);
    expect(estimatedDelivery({ status: 'paid', createdAt }, null)).toBeUndefined();
    expect(estimatedDelivery({ status: 'paid', createdAt }, undefined)).toBeUndefined();
    for (const status of ['delivered', 'cancelled', 'refunded'] as const) {
      expect(estimatedDelivery({ status, createdAt }, { minDays: 1, maxDays: 2 })).toBeUndefined();
    }
  });

  it('accepts whole days from 0 to 60 in order, and null to clear', () => {
    expect(parseDeliveryEstimate({ minDays: 0, maxDays: 60 })).toEqual({ minDays: 0, maxDays: 60 });
    expect(parseDeliveryEstimate(null)).toBeNull();
    for (const bad of [{ minDays: 3, maxDays: 2 }, { minDays: -1, maxDays: 2 }, { minDays: 1, maxDays: 61 }, { minDays: 1.5, maxDays: 2 }, { minDays: 1 }, [1, 2], 'two days', 3]) {
      expect(() => parseDeliveryEstimate(bad)).toThrow();
    }
  });

  it('stores the window, keeps it across other edits, and clears it on null', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      expect(pipeline.getConfig('default').deliveryEstimateDays).toBeUndefined();
      pipeline.saveConfig('default', { deliveryEstimateDays: { minDays: 2, maxDays: 5 } });
      pipeline.saveConfig('default', { maxDiscountPct: 15 });
      expect(pipeline.getConfig('default').deliveryEstimateDays).toEqual({ minDays: 2, maxDays: 5 });
      expect(() => pipeline.saveConfig('default', { deliveryEstimateDays: { minDays: 6, maxDays: 5 } })).toThrow(InvalidSalesConfigError);
      expect(pipeline.getConfig('default').deliveryEstimateDays).toEqual({ minDays: 2, maxDays: 5 });
      pipeline.saveConfig('default', { deliveryEstimateDays: null });
      expect(pipeline.getConfig('default').deliveryEstimateDays).toBeUndefined();
    } finally {
      pipeline.close();
    }
  });
});

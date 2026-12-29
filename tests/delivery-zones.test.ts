import { describe, expect, it } from 'bun:test';
import { normalizeAreaName, quoteDeliveryFee, type DeliveryZone } from '../src/sales/delivery-zones';

const zones: DeliveryZone[] = [
  { id: 'z1', name: 'المعادي', aliases: ['Maadi'], feeMinor: 3000, currency: 'EGP', freeAboveMinor: 100000, estimatedMinutes: 90 },
  { id: 'z2', name: 'مدينة نصر', aliases: ['Nasr City'], feeMinor: 4000, currency: 'EGP' },
  { id: 'z3', name: 'نصر', aliases: [], feeMinor: 4500, currency: 'EGP' },
  { id: 'z4', name: 'الزمالك', aliases: ['Zamalek'], feeMinor: 5000, currency: 'EGP' },
  { id: 'z5', name: 'Sheikh Zayed', aliases: ['الشيخ زايد'], feeMinor: 6000, currency: 'EGP' },
];

describe('delivery zone matcher (#969)', () => {
  it('folds case, diacritics, Arabic letter variants, the article and spacing', () => {
    expect(normalizeAreaName('  المَعادي ')).toBe('معادي');
    expect(normalizeAreaName('معادى')).toBe('معادي');
    expect(normalizeAreaName('MAADI')).toBe('maadi');
    expect(normalizeAreaName('Zamálek')).toBe('zamalek');
    expect(normalizeAreaName('مدينة   نصر')).toBe('مدينه نصر');
  });

  it('quotes exact names, aliases, diacritics and Arabic-script spellings', () => {
    for (const area of ['المعادي', 'معادى', 'maadi', 'Maadi', 'المَعادي']) {
      expect(quoteDeliveryFee(zones, area)).toEqual({ outcome: 'quote', zoneId: 'z1', zoneName: 'المعادي', feeMinor: 3000, currency: 'EGP', freeAboveMinor: 100000, estimatedMinutes: 90 });
    }
    expect(quoteDeliveryFee(zones, 'الشيخ زايد')).toMatchObject({ outcome: 'quote', zoneId: 'z5' });
  });

  it('finds the area inside a longer phrase, preferring the name that holds the others', () => {
    expect(quoteDeliveryFee(zones, 'التوصيل لمدينة نصر كام')).toMatchObject({ outcome: 'quote', zoneId: 'z2' });
    expect(quoteDeliveryFee(zones, 'delivery to zamalek please')).toMatchObject({ outcome: 'quote', zoneId: 'z4' });
    expect(quoteDeliveryFee(zones, 'هتوصلوا للمعادي؟')).toMatchObject({ outcome: 'quote', zoneId: 'z1' });
    expect(quoteDeliveryFee(zones, 'بالزمالك')).toMatchObject({ outcome: 'quote', zoneId: 'z4' });
    const banha: DeliveryZone[] = [{ id: 'b', name: 'بنها', aliases: [], feeMinor: 1, currency: 'EGP' }];
    expect(quoteDeliveryFee(banha, 'بنها')).toMatchObject({ outcome: 'quote', zoneId: 'b' });
  });

  it('names the candidates and quotes no fee when two zones fit equally', () => {
    expect(quoteDeliveryFee(zones, 'المعادي او الزمالك')).toEqual({ outcome: 'ambiguous', candidates: ['المعادي', 'الزمالك'] });
    const twins: DeliveryZone[] = [
      { id: 'a', name: 'Rehab', aliases: [], feeMinor: 1, currency: 'EGP' },
      { id: 'b', name: 'الرحاب', aliases: ['rehab'], feeMinor: 2, currency: 'EGP' },
    ];
    expect(quoteDeliveryFee(twins, 'rehab')).toEqual({ outcome: 'ambiguous', candidates: ['Rehab', 'الرحاب'] });
  });

  it('returns a typed no-quote for an area it does not know, and for empty text', () => {
    expect(quoteDeliveryFee(zones, 'الإسكندرية')).toEqual({ outcome: 'unknown_area' });
    expect(quoteDeliveryFee(zones, '   ')).toEqual({ outcome: 'unknown_area' });
    expect(quoteDeliveryFee([], 'maadi')).toEqual({ outcome: 'unknown_area' });
  });

  it('shows the free-above total and the time only when the zone has them', () => {
    expect(quoteDeliveryFee(zones, 'Zamalek')).not.toHaveProperty('freeAboveMinor');
    expect(quoteDeliveryFee(zones, 'Zamalek')).not.toHaveProperty('estimatedMinutes');
  });
});

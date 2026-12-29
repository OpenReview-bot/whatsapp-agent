import { describe, expect, it } from 'bun:test';
import { quoteDeliveryFee } from '../src/sales/delivery-zones';
import { DeliveryZonesStore, InvalidDeliveryZoneError, MAX_ACTIVE_ZONES } from '../src/sales/delivery-zones-store';

const BRAND = 'default';

describe('delivery zones store (#969)', () => {
  it('stores validated zones and quotes from them', () => {
    const store = new DeliveryZonesStore({ dbPath: ':memory:' });
    store.addMany(BRAND, [
      { name: ' المعادي ', aliases: ['Maadi', 'maadi', ' '], feeMinor: 3000, currency: 'egp', freeAboveMinor: 100000 },
      { name: 'Zamalek', feeMinor: 5000, currency: 'EGP', estimatedMinutes: 60 },
    ]);
    const zones = store.list(BRAND);
    expect(zones.map((zone) => [zone.name, zone.aliases, zone.currency])).toEqual([['Zamalek', [], 'EGP'], ['المعادي', ['Maadi', 'maadi'], 'EGP']]);
    expect(quoteDeliveryFee(zones, 'maadi')).toMatchObject({ outcome: 'quote', feeMinor: 3000, freeAboveMinor: 100000 });
    expect(store.list('other')).toEqual([]);
    store.close();
  });

  it('refuses bad values and writes nothing from a batch with one bad zone', () => {
    const store = new DeliveryZonesStore({ dbPath: ':memory:' });
    const bad = [
      { name: '', feeMinor: 1, currency: 'EGP' },
      { name: 'x'.repeat(81), feeMinor: 1, currency: 'EGP' },
      { name: 'A', feeMinor: -1, currency: 'EGP' },
      { name: 'A', feeMinor: 1.5, currency: 'EGP' },
      { name: 'A', feeMinor: 1, currency: 'EG' },
      { name: 'A', feeMinor: 1, currency: 'EGP', estimatedMinutes: 0 },
      { name: 'A', feeMinor: 1, currency: 'EGP', aliases: Array.from({ length: 11 }, (_, i) => `a${i}`) },
    ];
    for (const zone of bad) expect(() => store.addMany(BRAND, [zone])).toThrow(InvalidDeliveryZoneError);
    expect(() => store.addMany(BRAND, [{ name: 'Good', feeMinor: 1, currency: 'EGP' }, { name: 'A', feeMinor: -1, currency: 'EGP' }])).toThrow(InvalidDeliveryZoneError);
    expect(store.list(BRAND)).toEqual([]);
    store.close();
  });

  it('refuses a name another active zone already has, in any spelling', () => {
    const store = new DeliveryZonesStore({ dbPath: ':memory:' });
    store.addMany(BRAND, [{ name: 'المعادي', aliases: ['Maadi'], feeMinor: 1, currency: 'EGP' }]);
    expect(() => store.addMany(BRAND, [{ name: 'معادى', feeMinor: 2, currency: 'EGP' }])).toThrow('already has');
    expect(() => store.addMany(BRAND, [{ name: 'Degla', aliases: ['MAADI'], feeMinor: 2, currency: 'EGP' }])).toThrow('already has');
    expect(() => store.addMany(BRAND, [{ name: 'Degla', feeMinor: 2, currency: 'EGP' }, { name: 'degla', feeMinor: 2, currency: 'EGP' }])).toThrow('already has');
    store.close();
  });

  it('archives a zone out of quoting and keeps its row, freeing the name', () => {
    const store = new DeliveryZonesStore({ dbPath: ':memory:' });
    const [zone] = store.addMany(BRAND, [{ name: 'Zamalek', feeMinor: 1, currency: 'EGP' }]);
    expect(store.archive(BRAND, zone?.id ?? '')).toBe(true);
    expect(store.archive(BRAND, zone?.id ?? '')).toBe(false);
    expect(store.list(BRAND)).toEqual([]);
    expect(store.list(BRAND, { includeArchived: true }).map((row) => row.archived)).toEqual([true]);
    expect(store.addMany(BRAND, [{ name: 'Zamalek', feeMinor: 2, currency: 'EGP' }])).toHaveLength(1);
    store.close();
  });

  it('bounds the number of active zones', () => {
    const store = new DeliveryZonesStore({ dbPath: ':memory:' });
    store.addMany(BRAND, Array.from({ length: MAX_ACTIVE_ZONES }, (_, i) => ({ name: `Area ${i}`, feeMinor: 1, currency: 'EGP' })));
    expect(() => store.addMany(BRAND, [{ name: 'One more', feeMinor: 1, currency: 'EGP' }])).toThrow('at most');
    store.close();
  });
});

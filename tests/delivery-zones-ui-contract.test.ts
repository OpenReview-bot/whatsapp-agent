import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { DeliveryZonesStore } from '../src/sales/delivery-zones-store';
import { registerDeliveryZonesRoutes } from '../src/sales/delivery-zones-routes';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { deliveryZonesApi } from '../ui/src/api/delivery-zones';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const originalFetch = globalThis.fetch;
const stores: DeliveryZonesStore[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const store of stores.splice(0)) store.close();
});
const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

function serveRoutes(): void {
  const zones = new DeliveryZonesStore({ dbPath: ':memory:' });
  stores.push(zones);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerDeliveryZonesRoutes(app, { zones });
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${OWNER_TOKEN}`);
    return app.request(requestUrl(input), { ...init, headers });
  };
}

describe('cockpit delivery zones client (#969)', () => {
  it('adds, lists, previews and archives through the real routes', async () => {
    serveRoutes();
    const scope = { brandId: 'default' };
    const { zones } = await deliveryZonesApi.add(scope, [{ name: 'Nasr City', aliases: ['مدينة نصر'], feeMinor: 5_000, currency: 'EGP', freeAboveMinor: 100_000 }, { name: 'Maadi', feeMinor: 6_000, currency: 'EGP' }]);
    expect(zones).toHaveLength(2);
    expect((await deliveryZonesApi.list(scope)).zones.map((zone) => zone.name)).toEqual(['Maadi', 'Nasr City']);
    expect((await deliveryZonesApi.preview(scope, 'في مدينة نصر')).quote).toMatchObject({ outcome: 'quote', zoneName: 'Nasr City', feeMinor: 5_000 });
    expect((await deliveryZonesApi.preview(scope, 'Zamalek')).quote).toEqual({ outcome: 'unknown_area' });
    const maadi = zones.find((zone) => zone.name === 'Maadi');
    expect((await deliveryZonesApi.archive(scope, maadi?.id ?? '')).archived).toBe(true);
    expect((await deliveryZonesApi.list(scope)).zones.map((zone) => zone.name)).toEqual(['Nasr City']);
    expect((await deliveryZonesApi.list(scope, true)).zones.find((zone) => zone.name === 'Maadi')?.archived).toBe(true);
  });
});

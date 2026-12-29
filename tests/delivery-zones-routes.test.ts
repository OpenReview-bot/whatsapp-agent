import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../src/mcp/records';
import { DeliveryZonesStore } from '../src/sales/delivery-zones-store';
import { registerDeliveryZonesRoutes } from '../src/sales/delivery-zones-routes';
import { registerDashboardAuth } from '../src/server/dashboard-auth';

const BASE = '/api/brands/default/sales/delivery-zones';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}` };
const stores: DeliveryZonesStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function zonesApp() {
  const zones = new DeliveryZonesStore({ dbPath: ':memory:' });
  stores.push(zones);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerDeliveryZonesRoutes(app, { zones });
  return { app, zones };
}
const post = (app: Hono, path: string, body?: unknown) =>
  app.request(path, { method: 'POST', headers: { ...owner, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function json(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('expected a JSON object');
  return body;
}

describe('delivery zone routes (#969)', () => {
  it('serves the owner only', async () => {
    const { app } = zonesApp();
    expect((await app.request(BASE)).status).toBe(403);
    expect((await app.request(BASE, { method: 'POST', body: '{}' })).status).toBe(403);
    expect((await app.request(BASE, { headers: owner })).status).toBe(200);
  });

  it('adds a batch all or none, lists it, previews a quote and archives a zone', async () => {
    const { app } = zonesApp();
    const added = await post(app, BASE, { zones: [
      { name: 'Nasr City', aliases: ['مدينة نصر'], feeMinor: 5000, currency: 'egp', estimatedMinutes: 120 },
      { name: 'Maadi', feeMinor: 6000, currency: 'EGP', freeAboveMinor: 100_000 },
    ] });
    expect(added.status).toBe(201);
    const zones = (await json(added)).zones;
    expect(zones).toMatchObject([{ name: 'Nasr City', currency: 'EGP' }, { name: 'Maadi' }]);

    const clash = await post(app, BASE, { zones: [{ name: 'Zamalek', feeMinor: 4000, currency: 'EGP' }, { name: 'maadi', feeMinor: 1, currency: 'EGP' }] });
    expect(clash.status).toBe(400);
    expect((await json(await app.request(BASE, { headers: owner }))).zones).toHaveLength(2);

    const preview = await json(await app.request(`${BASE}/preview?area=${encodeURIComponent('ساكن في مدينة نصر')}`, { headers: owner }));
    expect(preview.quote).toMatchObject({ outcome: 'quote', zoneName: 'Nasr City', feeMinor: 5000, currency: 'EGP' });

    const maadi = Array.isArray(zones) ? zones.find((zone) => isRecord(zone) && zone.name === 'Maadi') : undefined;
    const id = isRecord(maadi) ? String(maadi.id) : '';
    expect((await post(app, `${BASE}/${id}/archive`)).status).toBe(200);
    expect((await post(app, `${BASE}/${id}/archive`)).status).toBe(404);
    expect((await json(await app.request(BASE, { headers: owner }))).zones).toHaveLength(1);
    expect((await json(await app.request(`${BASE}?includeArchived=1`, { headers: owner }))).zones).toHaveLength(2);
  });

  it('takes a single zone, and refuses bad shapes, bad values and empty batches with a reason', async () => {
    const { app } = zonesApp();
    expect((await post(app, BASE, { name: 'Dokki', feeMinor: 3000, currency: 'EGP' })).status).toBe(201);
    const shape = await post(app, BASE, { zones: [{ name: 'Giza', feeMinor: '30', currency: 'EGP' }] });
    expect(shape.status).toBe(400);
    expect((await json(shape)).error).toContain('Zone 1');
    expect((await post(app, BASE, { zones: [{ name: 'Giza', feeMinor: -1, currency: 'EGP' }] })).status).toBe(400);
    expect((await post(app, BASE, { zones: [] })).status).toBe(400);
    expect((await app.request(`${BASE}/preview?area=`, { headers: owner })).status).toBe(400);
  });
});

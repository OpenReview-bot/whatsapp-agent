import type { Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';
import { quoteDeliveryFee } from './delivery-zones';
import { InvalidDeliveryZoneError, MAX_ACTIVE_ZONES, type DeliveryZoneInput, type DeliveryZonesStore } from './delivery-zones-store';
import { validBrand } from './sales-feed-routes';

const BASE = '/api/brands/:brandId/sales/delivery-zones';
const MAX_PREVIEW_AREA = 200;

/** One zone as JSON sent it; the store validates the values, this only checks the shape. */
function zoneInput(value: unknown): DeliveryZoneInput | undefined {
  if (!isRecord(value)) return undefined;
  const { name, aliases, feeMinor, currency, freeAboveMinor, estimatedMinutes } = value;
  if (typeof name !== 'string' || typeof feeMinor !== 'number' || typeof currency !== 'string') return undefined;
  if (aliases !== undefined && !(Array.isArray(aliases) && aliases.every((alias) => typeof alias === 'string'))) return undefined;
  if (freeAboveMinor !== undefined && freeAboveMinor !== null && typeof freeAboveMinor !== 'number') return undefined;
  if (estimatedMinutes !== undefined && estimatedMinutes !== null && typeof estimatedMinutes !== 'number') return undefined;
  return {
    name, feeMinor, currency,
    ...(aliases !== undefined ? { aliases } : {}),
    ...(freeAboveMinor !== undefined ? { freeAboveMinor } : {}),
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
  };
}

/**
 * #969: the owner manages delivery zones here. Adding takes one zone or a batch of up to the active
 * limit, written all or none, so a pasted table never lands half. The preview answers what the
 * agent would quote for an area, from the same matcher, so the owner can test a spelling.
 */
export function registerDeliveryZonesRoutes(app: Hono, deps: { zones: DeliveryZonesStore }): void {
  for (const path of [BASE, `${BASE}/*`]) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      return next();
    });
  }

  app.get(BASE, (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ zones: deps.zones.list(brandId, { includeArchived: c.req.query('includeArchived') === '1' }) });
  });

  app.post(BASE, async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const body: unknown = await c.req.json().catch(() => null);
    const raw = isRecord(body) && Array.isArray(body.zones) ? body.zones : [body];
    if (raw.length === 0 || raw.length > MAX_ACTIVE_ZONES) return c.json({ error: `Send 1 to ${MAX_ACTIVE_ZONES} zones` }, 400);
    const inputs = raw.map(zoneInput);
    const badAt = inputs.findIndex((input) => input === undefined);
    if (badAt !== -1) return c.json({ error: `Zone ${badAt + 1} needs a name, a numeric feeMinor and a currency` }, 400);
    try {
      return c.json({ zones: deps.zones.addMany(brandId, inputs.filter((input): input is DeliveryZoneInput => input !== undefined)) }, 201);
    } catch (error) {
      if (error instanceof InvalidDeliveryZoneError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.post(`${BASE}/:id/archive`, (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return deps.zones.archive(brandId, c.req.param('id'))
      ? c.json({ archived: true })
      : c.json({ error: 'Active zone not found' }, 404);
  });

  app.get(`${BASE}/preview`, (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const area = c.req.query('area') ?? '';
    if (!area.trim() || area.length > MAX_PREVIEW_AREA) return c.json({ error: `area must be 1 to ${MAX_PREVIEW_AREA} characters` }, 400);
    return c.json({ quote: quoteDeliveryFee(deps.zones.list(brandId), area) });
  });
}

import type { ToolRegistry } from '../agent/tools';
import { DELIVERY_QUOTE_TOOL } from '../domain/commercial-evidence';
import { isRecord } from '../mcp/records';
import { quoteDeliveryFee } from './delivery-zones';
import type { DeliveryZonesStore } from './delivery-zones-store';

/** #969: off unless the owner turns it on; the zones must be filled first. */
export const DELIVERY_QUOTES_FLAG = 'WA_DELIVERY_QUOTES';
export const deliveryQuotesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env[DELIVERY_QUOTES_FLAG] === '1';

const MAX_AREA = 200;
const MAX_TOTAL_MINOR = 100_000_000;

/**
 * The delivery fee for an area, matched by code against the owner's zones. An area the table does
 * not hold, or one that fits two zones, returns no fee, so the agent asks or leaves it to the owner.
 * The fee this tool returns is the only one a reply may state without the owner's approval.
 */
export function registerDeliveryQuoteTool({ registry, brandId, zones }: { registry: Pick<ToolRegistry, 'register'>; brandId: string; zones: Pick<DeliveryZonesStore, 'list'> }): void {
  registry.register(brandId, {
    name: DELIVERY_QUOTE_TOOL,
    kind: 'read',
    trust: 'official',
    // The zone table is the owner's public price list; it carries no contact data.
    customerLane: 'public_catalog',
    scope: 'sales:read',
    description: 'The delivery fee for the area the customer named, from the owner\'s delivery zones. With found false, never state or guess a fee: ask which area (the candidates list the choices) or say the team will confirm it. With orderTotalMinor, freeApplied tells whether the order ships free',
    parameters: {
      type: 'OBJECT',
      properties: {
        area: { type: 'STRING', description: 'The area or address the customer gave' },
        orderTotalMinor: { type: 'INTEGER', description: 'The order total in minor units, when known' },
      },
      required: ['area'],
    },
    validate: (v): v is { area: string; orderTotalMinor?: number } =>
      isRecord(v) && typeof v.area === 'string' && v.area.trim().length > 0 && v.area.length <= MAX_AREA &&
      (v.orderTotalMinor === undefined || (typeof v.orderTotalMinor === 'number' && Number.isSafeInteger(v.orderTotalMinor) && v.orderTotalMinor >= 0 && v.orderTotalMinor <= MAX_TOTAL_MINOR)),
    execute: async ({ area, orderTotalMinor }) => {
      const quote = quoteDeliveryFee(zones.list(brandId), area);
      if (quote.outcome === 'ambiguous') return { found: false, reason: 'ambiguous', candidates: quote.candidates };
      if (quote.outcome === 'unknown_area') return { found: false, reason: 'unknown_area' };
      const freeApplied = orderTotalMinor !== undefined && quote.freeAboveMinor !== undefined && orderTotalMinor >= quote.freeAboveMinor;
      return {
        found: true,
        zone: quote.zoneName,
        feeMinor: freeApplied ? 0 : quote.feeMinor,
        currency: quote.currency,
        freeApplied,
        ...(quote.freeAboveMinor !== undefined ? { freeAboveMinor: quote.freeAboveMinor } : {}),
        ...(quote.estimatedMinutes !== undefined ? { estimatedMinutes: quote.estimatedMinutes } : {}),
      };
    },
  });
}

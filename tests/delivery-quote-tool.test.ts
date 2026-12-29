import { afterEach, describe, expect, it } from 'bun:test';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { DELIVERY_QUOTE_TOOL, evidenceFromToolResults, type TurnToolResult } from '../src/domain/commercial-evidence';
import { registerDeliveryQuoteTool } from '../src/sales/delivery-quote-tool';
import { DeliveryZonesStore } from '../src/sales/delivery-zones-store';

const BRAND = 'default';
const ctx = { brandId: BRAND, workflowId: 'wf', idempotencyKey: 'k' };
interface QuoteTool { meta: Record<string, unknown>; validate(value: unknown): boolean; execute(value: unknown): Promise<unknown> }
const stores: DeliveryZonesStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function quoteTool() {
  const zones = new DeliveryZonesStore({ dbPath: ':memory:' });
  stores.push(zones);
  zones.addMany(BRAND, [
    { name: 'Nasr City', aliases: ['مدينة نصر'], feeMinor: 5_000, currency: 'EGP', freeAboveMinor: 100_000, estimatedMinutes: 120 },
    { name: 'Maadi', feeMinor: 6_000, currency: 'EGP' },
    { name: 'New Maadi', feeMinor: 7_000, currency: 'EGP' },
  ]);
  const registered: QuoteTool[] = [];
  registerDeliveryQuoteTool({ registry: { register: (_brand, tool) => { registered.push({
    meta: { name: tool.name, kind: tool.kind, trust: tool.trust, customerLane: tool.customerLane },
    validate: (value) => tool.validate(value),
    execute: (value) => (tool.validate(value) ? tool.execute(value, ctx) : Promise.reject(new Error('invalid input'))),
  }); } }, brandId: BRAND, zones });
  const [tool] = registered;
  if (!tool) throw new Error('tool not registered');
  return { tool };
}
const asResult = (content: unknown): TurnToolResult => ({ namespacedName: DELIVERY_QUOTE_TOOL, trust: 'official', ok: true, content });

describe('delivery quote tool (#969)', () => {
  it('is an official public read the customer lane can use', () => {
    const { tool } = quoteTool();
    expect(tool.meta).toMatchObject({ name: DELIVERY_QUOTE_TOOL, kind: 'read', trust: 'official', customerLane: 'public_catalog' });
  });

  it('quotes a zone by code, applies free-above only with a total that reaches it, and never guesses', async () => {
    const { tool } = quoteTool();
    expect(await tool.execute({ area: 'ساكن في مدينة نصر' })).toEqual({ found: true, zone: 'Nasr City', feeMinor: 5_000, currency: 'EGP', freeApplied: false, freeAboveMinor: 100_000, estimatedMinutes: 120 });
    expect(await tool.execute({ area: 'Nasr City', orderTotalMinor: 120_000 })).toMatchObject({ found: true, feeMinor: 0, freeApplied: true });
    expect(await tool.execute({ area: 'Zamalek' })).toEqual({ found: false, reason: 'unknown_area' });
    expect(tool.validate({ area: '' })).toBe(false);
    expect(tool.validate({ area: 'Maadi', orderTotalMinor: -1 })).toBe(false);
  });

  it('lets a found quote back its own fee in the reply, and nothing else', async () => {
    const { tool } = quoteTool();
    const { evidence } = evidenceFromToolResults([asResult(await tool.execute({ area: 'Nasr City' }))]);
    expect(commercialClaimGate('Delivery to Nasr City is 50 EGP, free above 1000 EGP', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('Delivery to Nasr City is 40 EGP', evidence).unverified).toEqual(['40 EGP']);
    expect(commercialClaimGate('Delivery is free', evidence).unverified).toEqual(['is free']);

    const free = evidenceFromToolResults([asResult(await tool.execute({ area: 'Nasr City', orderTotalMinor: 150_000 }))]).evidence;
    expect(commercialClaimGate('Delivery is free for this order', free).unverified).toEqual([]);

    const none = evidenceFromToolResults([asResult(await tool.execute({ area: 'Zamalek' }))]).evidence;
    expect(commercialClaimGate('Delivery is 50 EGP', none).unverified).toEqual(['50 EGP']);
    // An untrusted tool of the same name backs nothing.
    const spoofed = evidenceFromToolResults([{ ...asResult({ found: true, zone: 'X', feeMinor: 5_000, currency: 'EGP' }), trust: 'untrusted' }]).evidence;
    expect(commercialClaimGate('Delivery is 50 EGP', spoofed).unverified).toEqual(['50 EGP']);
  });
});

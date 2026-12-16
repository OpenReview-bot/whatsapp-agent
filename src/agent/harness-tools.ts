import type { ToolRegistry } from './tools';
import { analyzeUnitEconomics, type UnitEconomicsInput } from '../founder/unit-economics';
import { simulateBuyerPanel, type SimulatePanelOptions } from '../founder/buyer-panel';
import type { FableFunnelEngine } from '../funnel';
import type { FunnelDispatchRequest } from '../funnel/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Registers Offer-Lab (unit economics & buyer panel simulation) as read-only
 * agentic harness tools in ToolRegistry.
 */
export function registerOfferLabTools(registry: ToolRegistry, brandId: string): void {
  registry.register(brandId, {
    name: 'offer_lab.analyze_unit_economics',
    kind: 'read',
    // #439: internal margins and break-even analysis; never in a customer turn.
    customerLane: 'excluded',
    scope: 'offer_lab:read',
    description: 'Compute deterministic unit economics, contribution margin, break-even, and payback for an offer before pitching.',
    parameters: {
      type: 'OBJECT',
      properties: {
        business: { type: 'STRING' },
        unit: { type: 'STRING' },
        price: { type: 'NUMBER' },
        variable: { type: 'ARRAY', items: { type: 'OBJECT' } },
        fixedMonthly: { type: 'ARRAY', items: { type: 'OBJECT' } },
        startup: { type: 'ARRAY', items: { type: 'OBJECT' } },
        daysPerMonth: { type: 'INTEGER' },
        capacityPerDay: { type: 'NUMBER' },
        planPerDay: { type: 'NUMBER' },
      },
      required: ['business', 'unit', 'price'],
    },
    validate: (value): value is UnitEconomicsInput =>
      isRecord(value) &&
      typeof value.business === 'string' &&
      typeof value.unit === 'string' &&
      typeof value.price === 'number' &&
      Number.isFinite(value.price),
    execute: async (input) => analyzeUnitEconomics(input),
  });

  registry.register(brandId, {
    name: 'offer_lab.simulate_buyer_panel',
    kind: 'read',
    // #439: internal pricing simulation; never in a customer turn.
    customerLane: 'excluded',
    scope: 'offer_lab:read',
    description: 'Simulate a 20-persona buyer panel and Van Westendorp price sensitivity for an offer pitch.',
    parameters: {
      type: 'OBJECT',
      properties: {
        customer: { type: 'OBJECT' },
        pitch: { type: 'STRING' },
        currentPrice: { type: 'NUMBER' },
        count: { type: 'INTEGER' },
      },
      required: ['customer', 'pitch'],
    },
    validate: (value): value is SimulatePanelOptions =>
      isRecord(value) &&
      isRecord(value.customer) &&
      typeof value.pitch === 'string' &&
      value.pitch.trim().length > 0,
    execute: async (input) => simulateBuyerPanel(input),
  });
}

/**
 * Registers Funnel (scatter-gather dispatch) and Sticker Studio (WebP sticker
 * delivery) as agentic harness tools in ToolRegistry.
 */
export function registerOperationalHarnessTools(
  registry: ToolRegistry,
  brandId: string,
  deps: {
    funnelEngine?: Pick<FableFunnelEngine, 'dispatch'>;
    sendSticker?: (chatId: string, bytes: Buffer) => Promise<unknown>;
  }
): void {
  if (deps.funnelEngine) {
    const engine = deps.funnelEngine;
    registry.register(brandId, {
      name: 'funnel.scatter_gather',
      kind: 'write',
      scope: 'funnel:write',
      description: 'Execute a registered parallel scatter-gather funnel dispatch across downstream targets.',
      parameters: {
        type: 'OBJECT',
        properties: {
          method: { type: 'STRING' },
          payload: { type: 'OBJECT' },
        },
        required: ['method'],
      },
      validate: (value): value is FunnelDispatchRequest =>
        isRecord(value) && typeof value.method === 'string' && value.method.trim().length > 0,
      execute: async (input) => engine.dispatch(input),
    });
  }

  if (deps.sendSticker) {
    const deliverSticker = deps.sendSticker;
    registry.register(brandId, {
      name: 'whatsapp.send_sticker',
      kind: 'write',
      scope: 'whatsapp:write',
      description: 'Send a WebP WhatsApp sticker (<= 100 KB) to an active chat.',
      parameters: {
        type: 'OBJECT',
        properties: {
          chatId: { type: 'STRING' },
          stickerBase64: { type: 'STRING' },
        },
        required: ['chatId', 'stickerBase64'],
      },
      validate: (value): value is { chatId: string; stickerBase64: string } =>
        isRecord(value) &&
        typeof value.chatId === 'string' &&
        value.chatId.trim().length > 0 &&
        typeof value.stickerBase64 === 'string' &&
        value.stickerBase64.trim().length > 0,
      execute: async ({ chatId, stickerBase64 }) => {
        const clean = stickerBase64.replace(/^data:image\/webp;base64,/, '');
        const bytes = Buffer.from(clean, 'base64');
        if (bytes.byteLength === 0 || bytes.byteLength > 101_888) {
          throw new Error('Sticker payload must be non-empty and <= 101,888 bytes');
        }
        await deliverSticker(chatId, bytes);
        return { sent: true, chatId, bytes: bytes.byteLength };
      },
    });
  }
}

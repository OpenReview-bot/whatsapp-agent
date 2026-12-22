import type { ToolRegistry } from './tools';
import { analyzeUnitEconomics, type UnitEconomicsInput } from '../founder/unit-economics';
import { simulateBuyerPanel, type SimulatePanelOptions } from '../founder/buyer-panel';
import type { FableFunnelEngine } from '../funnel';
import type { FunnelDispatchRequest } from '../funnel/types';
import {
  validateContactCardPayload, validateLocationPayload,
  type ContactCardPayload, type LocationPayload,
} from '../domain/location-contact-message';
import {
  parseShareSelection, type ShareSelection, type ShareSourceMetadata,
} from '../domain/shareable-sources';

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
    /** #498: ledger-backed location/contact sends (never a raw transport call). */
    sendLocation?: (chatId: string, payload: LocationPayload) => Promise<unknown>;
    sendContact?: (chatId: string, payload: ContactCardPayload) => Promise<unknown>;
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

  if (deps.sendLocation) {
    const deliverLocation = deps.sendLocation;
    registry.register(brandId, {
      name: 'whatsapp.send_location',
      kind: 'write',
      scope: 'whatsapp:write',
      description: 'Send a native WhatsApp location pin (latitude -90..90, longitude -180..180, optional name/address) to a chat through the send ledger.',
      parameters: {
        type: 'OBJECT',
        properties: {
          chatId: { type: 'STRING' },
          latitude: { type: 'NUMBER' },
          longitude: { type: 'NUMBER' },
          name: { type: 'STRING' },
          address: { type: 'STRING' },
        },
        required: ['chatId', 'latitude', 'longitude'],
      },
      validate: (value): value is { chatId: string; latitude: number; longitude: number; name?: string; address?: string } =>
        isRecord(value) &&
        typeof value.chatId === 'string' &&
        value.chatId.trim().length > 0 &&
        validateLocationPayload({
          latitude: value.latitude, longitude: value.longitude, name: value.name, address: value.address,
        }).ok,
      execute: async (input) => {
        const validated = validateLocationPayload({
          latitude: input.latitude, longitude: input.longitude, name: input.name, address: input.address,
        });
        if (!validated.ok) throw new Error('Invalid location payload');
        await deliverLocation(input.chatId, validated.value);
        return { sent: true, chatId: input.chatId };
      },
    });
  }

  if (deps.sendContact) {
    const deliverContact = deps.sendContact;
    registry.register(brandId, {
      name: 'whatsapp.send_contact',
      kind: 'write',
      scope: 'whatsapp:write',
      description: 'Send a native WhatsApp contact card (displayName plus 1-5 phone numbers; optional organization, emails, https url) through the send ledger. Only the fields given are exposed.',
      parameters: {
        type: 'OBJECT',
        properties: {
          chatId: { type: 'STRING' },
          displayName: { type: 'STRING' },
          organization: { type: 'STRING' },
          phones: { type: 'ARRAY', items: { type: 'OBJECT' } },
          emails: { type: 'ARRAY', items: { type: 'STRING' } },
          url: { type: 'STRING' },
        },
        required: ['chatId', 'displayName', 'phones'],
      },
      validate: (value): value is { chatId: string } & Record<string, unknown> =>
        isRecord(value) &&
        typeof value.chatId === 'string' &&
        value.chatId.trim().length > 0 &&
        validateContactCardPayload({
          displayName: value.displayName, firstName: value.firstName, lastName: value.lastName,
          organization: value.organization, title: value.title, phones: value.phones,
          emails: value.emails, url: value.url, address: value.address,
        }).ok,
      execute: async (input) => {
        const validated = validateContactCardPayload({
          displayName: input.displayName, firstName: input.firstName, lastName: input.lastName,
          organization: input.organization, title: input.title, phones: input.phones,
          emails: input.emails, url: input.url, address: input.address,
        });
        if (!validated.ok) throw new Error('Invalid contact card payload');
        await deliverContact(input.chatId, validated.value);
        return { sent: true, chatId: input.chatId };
      },
    });
  }
}

/**
 * #622: moderator-facing share tools. Selection is by configured source id
 * only — the schemas accept no coordinates or card fields, so an agent can
 * never invent a payload. Sends ride the send ledger like every other send.
 */
export function registerShareableSourceTools(
  registry: ToolRegistry,
  brandId: string,
  deps: {
    listSources: () => ShareSourceMetadata[];
    sendShare: (chatId: string, selection: ShareSelection) => Promise<unknown>;
  }
): void {
  registry.register(brandId, {
    name: 'shareable.list_sources',
    kind: 'read',
    // Business locations/cards the owner designated for customers; labels only.
    customerLane: 'public_catalog',
    scope: 'whatsapp:read',
    description: 'List the owner-configured locations and contact cards that may be shared with customers (ids and labels only, never coordinates or phone numbers).',
    parameters: { type: 'OBJECT', properties: {} },
    validate: (value): value is Record<string, never> =>
      isRecord(value) && Object.keys(value).length === 0,
    execute: async () => ({ sources: deps.listSources() }),
  });

  const shareTool = (kind: 'location' | 'contact') => {
    registry.register(brandId, {
      name: kind === 'location' ? 'whatsapp.send_shareable_location' : 'whatsapp.send_shareable_contact',
      kind: 'write',
      // A customer-lane write: held for owner preview like every other write (#447).
      customerLane: 'approval',
      scope: 'whatsapp:write',
      description: kind === 'location'
        ? 'Send an owner-configured business location to a chat by source id (from shareable.list_sources). Coordinates come from settings, never from the caller.'
        : 'Send an owner-configured contact card to a chat by source id (from shareable.list_sources). Card fields come from settings, never from the caller.',
      parameters: {
        type: 'OBJECT',
        properties: {
          chatId: { type: 'STRING' },
          sourceId: { type: 'STRING' },
        },
        required: ['chatId', 'sourceId'],
      },
      validate: (value): value is { chatId: string; sourceId: string } =>
        isRecord(value) &&
        Object.keys(value).every((key) => key === 'chatId' || key === 'sourceId') &&
        typeof value.chatId === 'string' &&
        value.chatId.trim().length > 0 &&
        parseShareSelection({ kind, sourceId: value.sourceId }) !== undefined,
      execute: async (input) => {
        const selection = parseShareSelection({ kind, sourceId: input.sourceId });
        if (!selection) throw new Error('Invalid share source id');
        await deps.sendShare(input.chatId, selection);
        return { sent: true, chatId: input.chatId, sourceId: selection.sourceId };
      },
    });
  };
  shareTool('location');
  shareTool('contact');
}

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { ProposalStore, type ProposalItemInput } from '../src/sales/proposal-store';

const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';

const priced = (): ProposalItemInput[] => [
  { sku: 'SKU-1', description: 'Winter bundle', quantity: 2, unitPriceCents: 25_000 },
  { sku: 'SKU-2', description: 'Shipping', quantity: 1, unitPriceCents: 5_000, discountPct: 10 },
];

function store(): ProposalStore {
  return new ProposalStore({ dbPath: ':memory:' });
}

describe('#462 proposal store and versioned numbering', () => {
  test('numbers proposals per brand and year, and keeps counting', () => {
    const s = store();
    try {
      const now = Date.UTC(2026, 5, 1);
      const first = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'egp', items: priced(), now });
      const second = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced(), now });
      const otherBrand = s.createDraft({ brandId: 'brand-2', chatId: CHAT, currency: 'EGP', items: priced(), now });
      const nextYear = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced(), now: Date.UTC(2027, 0, 2) });
      expect([first.number, second.number, otherBrand.number, nextYear.number]).toEqual(['2026-0001', '2026-0002', '2026-0001', '2027-0001']);
      expect(first.currency).toBe('EGP');
      expect(first.status).toBe('draft');
    } finally {
      s.close();
    }
  });

  test('an unpriced line blocks the send, and the gate is the store, not the caller', () => {
    const s = store();
    try {
      const draft = s.createDraft({
        brandId: BRAND, chatId: CHAT, currency: 'EGP',
        items: [{ description: 'Custom build', quantity: 1 }],
      });
      expect(draft.pricingStatus).toBe('unpriced');
      expect(draft.totalCents).toBe(0);
      expect(() => s.transition(draft.id, 'sending')).toThrow(/Every line needs a price/);
      let refused: unknown;
      try { s.transition(draft.id, 'sending'); } catch (error) { refused = error; }
      expect(refused).toMatchObject({ code: 'unpriced' });
    } finally {
      s.close();
    }
  });

  test('a revision is a new version of the same number and the old one is superseded', () => {
    const s = store();
    try {
      const v1 = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      const sent = s.transition(s.transition(v1.id, 'sending').id, 'sent');
      expect(sent.status).toBe('sent');
      const v2 = s.revise(sent.id, [...priced(), { sku: 'SKU-3', description: 'Installation', quantity: 1, unitPriceCents: 10_000 }]);
      expect(v2.number).toBe(v1.number);
      expect(v2.version).toBe(2);
      expect(v2.supersedesId).toBe(v1.id);
      expect(s.getProposal(v1.id)?.status).toBe('superseded');
      expect(s.versions(BRAND, v1.number).map((proposal) => proposal.version)).toEqual([1, 2]);
      expect(v2.totalCents).toBe(64_500); // 2×25,000 + (5,000 − 10%) + 10,000
    } finally {
      s.close();
    }
  });

  test('a decision is only possible from sent, and a decided proposal cannot be revised', () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      expect(() => s.decide(draft.id, 'accepted')).toThrow(/only be decided once it has been sent/);
      const sent = s.transition(s.transition(draft.id, 'sending').id, 'sent');
      const accepted = s.decide(sent.id, 'accepted', 'customer said yes on the call');
      expect(accepted).toMatchObject({ status: 'accepted', decisionReason: 'customer said yes on the call' });
      expect(accepted.decidedAt).toBeGreaterThan(0);
      expect(() => s.revise(accepted.id, priced())).toThrow(/cannot be revised/);
    } finally {
      s.close();
    }
  });

  test('an illegal transition names the legal next steps instead of silently doing nothing', () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      expect(() => s.transition(draft.id, 'accepted')).toThrow(/legal next: sending, cancelled/);
      expect(s.getProposal(draft.id)?.status).toBe('draft');
    } finally {
      s.close();
    }
  });

  test('refuses a proposal with no lines, a bad quantity or a bad currency', () => {
    const s = store();
    try {
      expect(() => s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: [] })).toThrow(/at least one line/);
      expect(() => s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'POUNDS', items: priced() })).toThrow(/three-letter currency/);
      expect(() => s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: [{ description: 'x', quantity: 0, unitPriceCents: 100 }] }))
        .toThrow(/whole quantity/);
      expect(s.listProposals(BRAND)).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('a discount is applied per line and never summed across currencies', () => {
    const s = store();
    try {
      const proposal = s.createDraft({
        brandId: BRAND, chatId: CHAT, currency: 'EGP',
        items: [
          { description: 'A', quantity: 1, unitPriceCents: 100_000, discountPct: 25 },
          { description: 'B', quantity: 3, unitPriceCents: 1_000 },
        ],
      });
      expect(proposal.totalCents).toBe(78_000);
      expect(proposal.currency).toBe('EGP');
    } finally {
      s.close();
    }
  });
});

describe('#462 the proposal routes', () => {
  test('list a brand\'s proposals and read one with its version chain', async () => {
    const caps = createCapabilities(':memory:');
    try {
      const draft = caps.proposals.createDraft({ brandId: 'default', chatId: CHAT, currency: 'EGP', items: priced() });
      const server = new Hono();
      registerCapabilityRoutes(server, caps, 'test-owner-token');
      const headers = { 'x-agent-owner-token': 'test-owner-token' };

      const list = await server.request('/api/brands/default/sales/proposals', { headers });
      expect(list.status).toBe(200);
      const listed: unknown = await list.json();
      expect(JSON.stringify(listed)).toContain(draft.number);

      const detail = await server.request(`/api/brands/default/sales/proposals/${draft.id}`, { headers });
      expect(detail.status).toBe(200);
      const body: unknown = await detail.json();
      expect(JSON.stringify(body)).toContain('"versions"');

      // A proposal from another brand is not visible through this brand's route.
      const other = await server.request(`/api/brands/other/sales/proposals/${draft.id}`, { headers });
      expect(other.status).toBe(404);
    } finally {
      caps.close();
    }
  });
});

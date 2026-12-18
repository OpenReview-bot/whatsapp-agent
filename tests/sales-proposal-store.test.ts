import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataFilePath } from '../src/persistence/sqlite/data-files';
import { eraseContact, exportContact } from '../src/persistence/data-subject/data-subject';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { ProposalStore, type ProposalItemInput } from '../src/sales/proposal-store';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import type { SalesStage } from '../src/sales/types';

const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';

const priced = (): ProposalItemInput[] => [
  { sku: 'SKU-1', description: 'Winter bundle', quantity: 2, unitPriceCents: 25_000 },
  { sku: 'SKU-2', description: 'Shipping', quantity: 1, unitPriceCents: 5_000, discountPct: 10 },
];

function store(): ProposalStore {
  return new ProposalStore({
    dbPath: ':memory:',
    authority: {
      verifyDelivery: (claim) => claim.brandId === BRAND && claim.chatId === CHAT && /^wamid\.fixture-[12]$/.test(claim.messageId),
      verifyDecision: (claim) => claim.brandId === BRAND && claim.chatId === CHAT && claim.messageId === 'wamid.fixture-2',
    },
  });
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
      expect(() => s.transition(BRAND, draft.id, 'sending')).toThrow(/Every line needs a price/);
      let refused: unknown;
      try { s.transition(BRAND, draft.id, 'sending'); } catch (error) { refused = error; }
      expect(refused).toMatchObject({ code: 'unpriced' });
    } finally {
      s.close();
    }
  });

  test('a revision is a new version of the same number and the old one is superseded', () => {
    const s = store();
    try {
      const v1 = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      s.transition(BRAND, v1.id, 'sending');
      const sent = s.recordDelivery(BRAND, v1.id, 'wamid.fixture-1');
      expect(sent.status).toBe('sent');
      const v2 = s.revise(BRAND, sent.id, [...priced(), { sku: 'SKU-3', description: 'Installation', quantity: 1, unitPriceCents: 10_000 }]);
      expect(v2.number).toBe(v1.number);
      expect(v2.version).toBe(2);
      expect(v2.supersedesId).toBe(v1.id);
      expect(s.getProposal(BRAND, v1.id)?.status).toBe('superseded');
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
      expect(() => s.decide(BRAND, draft.id, 'accepted')).toThrow(/only be decided once it has been sent/);
      s.transition(BRAND, draft.id, 'sending');
      const sent = s.recordDelivery(BRAND, draft.id, 'wamid.fixture-2');
      const accepted = s.decide(BRAND, sent.id, 'accepted', 'customer said yes on the call');
      expect(accepted).toMatchObject({ status: 'accepted', decisionReason: 'customer said yes on the call' });
      expect(accepted.decidedAt).toBeGreaterThan(0);
      expect(() => s.revise(BRAND, accepted.id, priced())).toThrow(/cannot be revised/);
    } finally {
      s.close();
    }
  });

  test('an illegal transition names the legal next steps instead of silently doing nothing', () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      expect(() => s.transition(BRAND, draft.id, 'accepted')).toThrow(/legal next: sending, cancelled/);
      expect(s.getProposal(BRAND, draft.id)?.status).toBe('draft');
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
      registerCapabilityRoutes(server, caps, 'test-owner-token', 'default');
      const headers = { 'x-agent-owner-token': 'test-owner-token' };

      expect((await server.request('/api/brands/default/sales/proposals')).status).toBe(401);
      const list = await server.request('/api/brands/default/sales/proposals', { headers });
      expect(list.status).toBe(200);
      expect(list.headers.get('cache-control')).toBe('no-store');
      const listed: unknown = await list.json();
      expect(JSON.stringify(listed)).toContain(draft.number);

      const detail = await server.request(`/api/brands/default/sales/proposals/${draft.id}`, { headers });
      expect(detail.status).toBe(200);
      const body: unknown = await detail.json();
      expect(JSON.stringify(body)).toContain('"versions"');

      // A proposal from another brand is not visible through this brand's route.
      caps.proposals.createDraft({ brandId: 'other', chatId: CHAT, currency: 'EGP', items: [{ description: 'private other brand', quantity: 1 }] });
      const other = await server.request(`/api/brands/other/sales/proposals/${draft.id}`, { headers });
      expect(other.status).toBe(404);
      expect((await server.request('/api/brands/other/sales/proposals', { headers })).status).toBe(404);
      const unconfigured = new Hono();
      registerCapabilityRoutes(unconfigured, caps, 'test-owner-token');
      expect((await unconfigured.request('/api/brands/default/sales/proposals', { headers })).status).toBe(404);
    } finally {
      caps.close();
    }
  });
});

describe('proposal safety boundaries', () => {
  test('unsafe arithmetic, ambiguous currency, and already expired quotes never consume a number', () => {
    const s = store();
    try {
      const now = Date.UTC(2026, 6, 1);
      const input = { brandId: BRAND, chatId: CHAT, currency: 'EGP', now };
      expect(() => s.createDraft({ ...input, items: [{ description: 'A', quantity: 2, unitPriceCents: Number.MAX_SAFE_INTEGER }] })).toThrow();
      expect(() => s.createDraft({ ...input, currency: 'ZZZ', items: priced() })).toThrow();
      expect(() => s.createDraft({ ...input, items: priced(), validUntil: now })).toThrow();
      expect(s.createDraft({ ...input, items: priced() }).number).toBe('2026-0001');
    } finally {
      s.close();
    }
  });

  test('a stale or in-flight proposal cannot be revised into a competing version', () => {
    const s = store();
    try {
      const first = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      s.revise(BRAND, first.id, priced());
      expect(() => s.revise(BRAND, first.id, priced())).toThrow(/latest|superseded/i);
      const inflight = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      s.transition(BRAND, inflight.id, 'sending');
      expect(() => s.revise(BRAND, inflight.id, priced())).toThrow(/sending|in flight/i);
    } finally {
      s.close();
    }
  });
});

test('draft store has no live sending authority and rejects cross-brand mutation', () => {
  const s = new ProposalStore({ dbPath: ':memory:' });
  try {
    const draft = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
    expect(() => s.transition('other', draft.id, 'sending')).toThrow(/not found/);
    expect(() => s.transition(BRAND, draft.id, 'sending')).toThrow(/delivery is not enabled/);
    expect(s.getProposal(BRAND, draft.id)?.status).toBe('draft');
  } finally {
    s.close();
  }
});

test('contact export and erasure cover proposal versions and line items without resetting numbering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proposal-privacy-'));
  try {
    const dbPath = dataFilePath('salesPipeline', dir);
    const otherChat = '201112223334@s.whatsapp.net';
    const otherItems = [{ description: 'synthetic unrelated quote line', quantity: 2, unitPriceCents: 500 }];
    const s = new ProposalStore({ dbPath });
    try {
      const first = s.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() });
      s.revise(BRAND, first.id, [{ description: 'synthetic private quote line', quantity: 1 }]);
      s.createDraft({ brandId: BRAND, chatId: otherChat, currency: 'EGP', items: otherItems });
      const exported = JSON.stringify(exportContact({ dataDir: dir, phone: '+201112223333' }));
      expect(exported).toContain('synthetic private quote line');
      expect(exported).not.toContain('synthetic unrelated quote line');
    } finally {
      s.close();
    }
    eraseContact({ dataDir: dir, phone: '+201112223333' });
    const reopened = new ProposalStore({ dbPath });
    try {
      const remaining = reopened.listProposals(BRAND);
      expect(remaining.map((row) => row.chatId)).toEqual([otherChat]);
      expect(remaining[0]?.items).toMatchObject(otherItems);
      expect(reopened.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced() }).number).toMatch(/-0003$/);
      expect(JSON.stringify(exportContact({ dataDir: dir, phone: '+201112223333' }))).not.toContain('synthetic private quote line');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function authorizedProposalStore(): ProposalStore {
  return new ProposalStore({
    dbPath: ':memory:',
    authority: {
      verifyDelivery: (claim) => claim.brandId === 'default' && claim.chatId === CHAT && claim.messageId === 'wamid.fixture-2',
      verifyDecision: (claim) => claim.brandId === 'default' && claim.chatId === CHAT && claim.messageId === 'wamid.fixture-2',
    },
  });
}

function sentProposal(proposalStore: ProposalStore) {
  const draft = proposalStore.createDraft({ brandId: 'default', chatId: CHAT, currency: 'EGP', items: priced() });
  proposalStore.transition('default', draft.id, 'sending');
  return proposalStore.recordDelivery('default', draft.id, 'wamid.fixture-2');
}

function decisionServer(caps: ReturnType<typeof createCapabilities>, proposalStore: ProposalStore) {
  const app = new Hono();
  registerSalesRoutes(app, {
    catalog: caps.salesCatalog,
    pipeline: caps.salesPipeline,
    proposals: {
      store: proposalStore,
      brandId: 'default',
      owner: (c) => c.req.header('x-agent-owner-token') === 'test-owner-token',
    },
  });
  return { app, headers: { 'x-agent-owner-token': 'test-owner-token', 'content-type': 'application/json' } };
}

describe('#462 deciding a proposal', () => {
  test('accepting moves the deal to post_sale, and accepting twice answers 409', async () => {
    const caps = createCapabilities(':memory:');
    const proposalStore = authorizedProposalStore();
    try {
      const walk: SalesStage[] = ['value_framing', 'objection_handling', 'closing'];
      for (const stage of walk) {
        caps.salesPipeline.upsertDeal({
          brandId: 'default', chatId: CHAT, stage, intentScore: 70, recommendedSkus: [], detectedSignals: [],
          discountAppliedPct: 0, nextBestAction: 'Send the winter bundle quote with delivery date',
          qualification: { budget: 'approved', authority: 'owner', need: 'bundle', timeline: 'this week' },
          valueCents: 64_500, currency: 'EGP',
        });
      }
      const proposal = sentProposal(proposalStore);
      const { app, headers } = decisionServer(caps, proposalStore);
      const accepted = await app.request(`/api/brands/default/sales/proposals/${proposal.id}/accept`, { method: 'POST', headers });
      expect(accepted.status).toBe(200);
      const body: unknown = await accepted.json();
      expect(JSON.stringify(body)).toContain('"dealWon":true');
      expect(caps.salesPipeline.getDeal('default', CHAT)?.stage).toBe('post_sale');

      const again = await app.request(`/api/brands/default/sales/proposals/${proposal.id}/accept`, { method: 'POST', headers });
      expect(again.status).toBe(409);
      const conflict: unknown = await again.json();
      expect(JSON.stringify(conflict)).toContain('not_sent');
    } finally {
      proposalStore.close();
      caps.close();
    }
  });

  test('declining keeps the deal and its value exactly as they were', async () => {
    const caps = createCapabilities(':memory:');
    const proposalStore = authorizedProposalStore();
    try {
      caps.salesPipeline.upsertDeal({
        brandId: 'default', chatId: CHAT, stage: 'value_framing', intentScore: 70, recommendedSkus: [], detectedSignals: [],
        discountAppliedPct: 0, nextBestAction: 'Send the winter bundle quote with delivery date',
        qualification: { budget: 'approved', authority: 'owner', need: 'bundle', timeline: 'this week' },
        valueCents: 64_500, currency: 'EGP',
      });
      const proposal = sentProposal(proposalStore);
      const { app, headers } = decisionServer(caps, proposalStore);
      const declined = await app.request(`/api/brands/default/sales/proposals/${proposal.id}/decline`, {
        method: 'POST', headers, body: JSON.stringify({ reason: 'too expensive this month' }),
      });
      expect(declined.status).toBe(200);
      const deal = caps.salesPipeline.getDeal('default', CHAT);
      expect(deal?.stage).toBe('value_framing');
      expect(deal?.valueCents).toBe(64_500);
      expect(proposalStore.getProposal('default', proposal.id)).toMatchObject({ status: 'declined', decisionReason: 'too expensive this month' });
    } finally {
      proposalStore.close();
      caps.close();
    }
  });

  test('an acceptance stands even when there is no deal to advance', async () => {
    const caps = createCapabilities(':memory:');
    const proposalStore = authorizedProposalStore();
    try {
      const proposal = sentProposal(proposalStore);
      const { app, headers } = decisionServer(caps, proposalStore);
      const accepted = await app.request(`/api/brands/default/sales/proposals/${proposal.id}/accept`, { method: 'POST', headers });
      expect(accepted.status).toBe(200);
      const body: unknown = await accepted.json();
      // The customer's answer is recorded; the missing deal is bookkeeping, reported not thrown.
      expect(proposalStore.getProposal('default', proposal.id)?.status).toBe('accepted');
      expect(JSON.stringify(body)).toContain('"dealWon":false');
      expect(JSON.stringify(body)).toContain('dealNote');
    } finally {
      proposalStore.close();
      caps.close();
    }
  });

  test('a proposal that was never sent cannot be decided, and an unknown one is 404', async () => {
    const caps = createCapabilities(':memory:');
    const proposalStore = authorizedProposalStore();
    try {
      const draft = proposalStore.createDraft({ brandId: 'default', chatId: CHAT, currency: 'EGP', items: priced() });
      const { app, headers } = decisionServer(caps, proposalStore);
      const early = await app.request(`/api/brands/default/sales/proposals/${draft.id}/accept`, { method: 'POST', headers });
      expect(early.status).toBe(409);
      const missing = await app.request('/api/brands/default/sales/proposals/does-not-exist/accept', { method: 'POST', headers });
      expect(missing.status).toBe(404);
    } finally {
      proposalStore.close();
      caps.close();
    }
  });
});

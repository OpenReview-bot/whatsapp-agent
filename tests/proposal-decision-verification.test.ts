import { describe, expect, test } from 'bun:test';
import { ProposalStore, type ProposalItemInput } from '../src/sales/proposal-store';

/**
 * #462: a proposal decision is the moment money is agreed. The store only records one when the
 * authority verifies the claim against the message that actually delivered the proposal, but no
 * test covered the refusal: the existing cases all decide through a verifier that accepts the
 * delivered id, so a store that recorded an unverified acceptance would have looked healthy.
 * These pin the gate itself.
 */
const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';
const DELIVERED = 'wamid.delivered-1';

const priced = (): ProposalItemInput[] => [{ sku: 'SKU-1', description: 'Winter bundle', quantity: 1, unitPriceCents: 25_000 }];

function storeWith(verifyDecision: (claim: { messageId: string; decision: string }) => boolean): ProposalStore {
  return new ProposalStore({
    dbPath: ':memory:',
    authority: {
      verifyDelivery: (claim) => claim.brandId === BRAND && claim.chatId === CHAT && claim.messageId === DELIVERED,
      verifyDecision: (claim) => verifyDecision(claim),
    },
  });
}

/** A proposal that has been sent and whose delivery is recorded, so only the decision is in question. */
function sentProposal(store: ProposalStore) {
  const draft = store.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced(), now: Date.UTC(2026, 11, 17) });
  store.transition(BRAND, draft.id, 'sending');
  return store.recordDelivery(BRAND, draft.id, DELIVERED);
}

describe('#462 a proposal decision is only recorded when it is verified', () => {
  test('the verifier sees the delivered message and the decision, and a yes records it', () => {
    const claims: { messageId: string; decision: string }[] = [];
    const store = storeWith((claim) => { claims.push(claim); return claim.messageId === DELIVERED && claim.decision === 'accepted'; });
    try {
      const sent = sentProposal(store);
      const accepted = store.decide(BRAND, sent.id, 'accepted');
      expect(accepted.status).toBe('accepted');
      expect(claims).toEqual([expect.objectContaining({ messageId: DELIVERED, decision: 'accepted' })]);
    } finally {
      store.close();
    }
  });

  test('a verifier that says no leaves the proposal sent, with no decision recorded', () => {
    const store = storeWith(() => false);
    try {
      const sent = sentProposal(store);
      expect(() => store.decide(BRAND, sent.id, 'accepted')).toThrow(/not verified/);
      const after = store.getProposal(BRAND, sent.id);
      // The status and the decision fields are untouched: nothing was agreed.
      expect(after).toMatchObject({ status: 'sent' });
      expect(after?.decidedAt).toBeUndefined();
      expect(after?.decisionReason).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test('a decision claimed against another message id is refused, even for the right chat', () => {
    const store = storeWith((claim) => claim.messageId === 'wamid.some-other-message');
    try {
      const sent = sentProposal(store);
      expect(() => store.decide(BRAND, sent.id, 'declined')).toThrow(/not verified/);
      expect(store.getProposal(BRAND, sent.id)?.status).toBe('sent');
    } finally {
      store.close();
    }
  });

  test('a store built without an authority cannot even record a delivery, so no decision is reachable', () => {
    const store = new ProposalStore({ dbPath: ':memory:' });
    try {
      const draft = store.createDraft({ brandId: BRAND, chatId: CHAT, currency: 'EGP', items: priced(), now: Date.UTC(2026, 11, 17) });
      // A store with no authority cannot put a proposal on the wire at all, so there is nothing a
      // decision could ever be checked against and no path to a recorded acceptance.
      expect(() => store.transition(BRAND, draft.id, 'sending')).toThrow(/not enabled/);
      expect(store.getProposal(BRAND, draft.id)?.status).toBe('draft');
      expect(() => store.decide(BRAND, draft.id, 'accepted')).toThrow(/only be decided once it has been sent/);
    } finally {
      store.close();
    }
  });

  test('a declined proposal records its reason and refuses a second decision', () => {
    const store = storeWith(() => true);
    try {
      const sent = sentProposal(store);
      const declined = store.decide(BRAND, sent.id, 'declined', 'price too high');
      expect(declined).toMatchObject({ status: 'declined', decisionReason: 'price too high' });
      expect(() => store.decide(BRAND, sent.id, 'accepted')).toThrow(/only be decided once it has been sent/);
      expect(store.getProposal(BRAND, sent.id)?.status).toBe('declined');
    } finally {
      store.close();
    }
  });
});

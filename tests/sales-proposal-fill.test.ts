import { describe, expect, test } from 'bun:test';
import { ProposalStore } from '../src/sales/proposal-store';
import { proposalFillTargets, suggestProposalFill } from '../src/sales/proposal-fill';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201112223333@s.whatsapp.net';

function store(): ProposalStore {
  return new ProposalStore({ dbPath: ':memory:' });
}

function modelReturning(payload: unknown, calls: string[] = []) {
  return {
    generateContent: async (contents: { parts: { text?: string }[] }[]) => {
      calls.push(contents[0]?.parts[0]?.text ?? '');
      return { text: typeof payload === 'string' ? payload : JSON.stringify(payload) };
    },
  };
}

const transcript = [
  { text: 'عايز الباكدج الشتوي بكام؟' },
  { text: 'الأسعار عندنا 2500 جنيه للباكدج، والتركيب 400 جنيه' },
];

describe('#462 fill-from-conversation', () => {
  test('offers a price for an unpriced line when the conversation states it', async () => {
    const s = store();
    try {
      const draft = s.createDraft({
        brandId: 'brand-1', chatId: CHAT, currency: 'EGP',
        items: [{ description: 'Winter bundle', quantity: 1 }, { description: 'Installation', quantity: 1, unitPriceCents: 40_000 }],
      });
      const unpriced = draft.items.find((item) => item.unitPriceCents === undefined);
      expect(unpriced).toBeDefined();
      const targets = proposalFillTargets(draft);
      expect(targets.map((target) => target.itemId)).toEqual([unpriced?.id ?? '']);

      const result = await suggestProposalFill(
        { model: llmProviderFromGeminiStub(modelReturning([{ itemId: unpriced?.id, value: 250_000, evidence: 'الأسعار عندنا 2500 جنيه للباكدج' }])) },
        { proposal: draft, transcript }
      );
      expect(result.suggestions).toHaveLength(1);
      expect(result.suggestions[0]).toMatchObject({ value: 250_000, target: { kind: 'item_price' } });
      expect(result.rejected).toEqual([]);
      // The suggestion never writes: the stored proposal is unchanged.
      expect(s.getProposal('brand-1', draft.id)?.items.find((item) => item.id === unpriced?.id)?.unitPriceCents).toBeUndefined();
      expect(s.getProposal('brand-1', draft.id)?.pricingStatus).toBe('unpriced');
    } finally {
      s.close();
    }
  });

  test('rejects evidence the conversation never contained', async () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: 'brand-1', chatId: CHAT, currency: 'EGP', items: [{ description: 'Bundle', quantity: 1 }] });
      const itemId = draft.items[0]?.id ?? '';
      const result = await suggestProposalFill(
        { model: llmProviderFromGeminiStub(modelReturning([{ itemId, value: 100_000, evidence: 'وافقت على 1000 جنيه' }])) },
        { proposal: draft, transcript }
      );
      expect(result.suggestions).toEqual([]);
      expect(result.rejected).toEqual([{ itemId, reason: 'ungrounded' }]);
    } finally {
      s.close();
    }
  });

  test('rejects a suggestion for a line that already has a price', async () => {
    const s = store();
    try {
      const draft = s.createDraft({
        brandId: 'brand-1', chatId: CHAT, currency: 'EGP',
        items: [{ description: 'Bundle', quantity: 1, unitPriceCents: 250_000 }, { description: 'Install', quantity: 1 }],
      });
      const priced = draft.items[0];
      const result = await suggestProposalFill(
        { model: llmProviderFromGeminiStub(modelReturning([{ itemId: priced?.id, value: 999, evidence: 'الأسعار عندنا 2500 جنيه للباكدج' }])) },
        { proposal: draft, transcript }
      );
      expect(result.rejected).toEqual([{ itemId: priced?.id ?? '', reason: 'not_a_target' }]);
      expect(result.suggestions).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('rejects a negative or fractional price', async () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: 'brand-1', chatId: CHAT, currency: 'EGP', items: [{ description: 'Bundle', quantity: 1 }] });
      const itemId = draft.items[0]?.id ?? '';
      const negative = await suggestProposalFill(
        { model: llmProviderFromGeminiStub(modelReturning([{ itemId, value: -5, evidence: 'الأسعار عندنا 2500 جنيه للباكدج' }])) },
        { proposal: draft, transcript }
      );
      expect(negative.rejected).toEqual([{ itemId, reason: 'invalid_value' }]);
      const fractional = await suggestProposalFill(
        { model: llmProviderFromGeminiStub(modelReturning([{ itemId, value: 25.5, evidence: 'الأسعار عندنا 2500 جنيه للباكدج' }])) },
        { proposal: draft, transcript }
      );
      expect(fractional.rejected).toEqual([{ itemId, reason: 'invalid_value' }]);
    } finally {
      s.close();
    }
  });

  test('an unparseable or failed model answer yields no suggestions and no throw', async () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: 'brand-1', chatId: CHAT, currency: 'EGP', items: [{ description: 'Bundle', quantity: 1 }] });
      expect(await suggestProposalFill({ model: llmProviderFromGeminiStub(modelReturning('I cannot help with that')) }, { proposal: draft, transcript }))
        .toEqual({ targets: proposalFillTargets(draft), suggestions: [], rejected: [] });
      const failing = llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('model down'); } });
      expect(await suggestProposalFill({ model: failing }, { proposal: draft, transcript }))
        .toEqual({ targets: proposalFillTargets(draft), suggestions: [], rejected: [] });
    } finally {
      s.close();
    }
  });

  test('a fully priced proposal asks the model nothing', async () => {
    const s = store();
    try {
      const draft = s.createDraft({ brandId: 'brand-1', chatId: CHAT, currency: 'EGP', items: [{ description: 'Bundle', quantity: 1, unitPriceCents: 1_000 }] });
      const calls: string[] = [];
      const result = await suggestProposalFill({ model: llmProviderFromGeminiStub(modelReturning([], calls)) }, { proposal: draft, transcript });
      expect(result.targets).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      s.close();
    }
  });
});

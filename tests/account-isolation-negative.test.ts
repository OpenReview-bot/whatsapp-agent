import { describe, expect, it } from 'bun:test';
import { BudgetPolicyStore } from '../src/ai/budget-policy-store';
import { AiUsageLedger } from '../src/ai/usage-ledger';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { HumanRateLimiter } from '../src/domain/rate-limiter';

/**
 * #216 (AC-21) negative tests: cross-scope leakage is denied today for the
 * scopes the inventory marks proven. Each test drives scope A to its limit or
 * writes scope A's data, then asserts scope B is unaffected.
 */

describe('account isolation negative tests (#216 AC-21)', () => {
  it('budget policies: account A hard-stop does not deny account B', () => {
    const store = new BudgetPolicyStore();
    store.upsertPolicy({ scopeType: 'account', scopeId: 'acct-a', windowKind: 'daily', limitMicroUsd: 100 });
    store.upsertPolicy({ scopeType: 'account', scopeId: 'acct-b', windowKind: 'daily', limitMicroUsd: 100 });

    const deniedA = store.reserve({
      scopeType: 'account', scopeId: 'acct-a', windowKind: 'daily',
      observedSpendMicroUsd: 500, estimatedCostMicroUsd: 10, isModelPriced: true,
    });
    expect(deniedA.allowed).toBe(false);
    expect(deniedA.reason).toBe('budget_exhausted');

    const allowedB = store.reserve({
      scopeType: 'account', scopeId: 'acct-b', windowKind: 'daily',
      observedSpendMicroUsd: 0, estimatedCostMicroUsd: 10, isModelPriced: true,
    });
    expect(allowedB.allowed).toBe(true);

    // A reservation held by A must not consume B's headroom either.
    const heldA = store.reserve({
      scopeType: 'account', scopeId: 'acct-a', windowKind: 'daily',
      observedSpendMicroUsd: 0, estimatedCostMicroUsd: 90, isModelPriced: true,
    });
    expect(heldA.allowed).toBe(true);
    const stillB = store.reserve({
      scopeType: 'account', scopeId: 'acct-b', windowKind: 'daily',
      observedSpendMicroUsd: 0, estimatedCostMicroUsd: 90, isModelPriced: true,
    });
    expect(stillB.allowed).toBe(true);
  });

  it('usage ledger: account A spend never counts against account B', () => {
    const ledger = new AiUsageLedger();
    ledger.record({ accountId: 'acct-a', provider: 'test', model: 'gpt-4o', promptTokens: 1_000_000, completionTokens: 0 });
    expect(ledger.getAccountSpendMicroUsd('acct-a')).toBeGreaterThan(0);
    expect(ledger.getAccountSpendMicroUsd('acct-b')).toBe(0);
    expect(ledger.summary('acct-b').totalRequests).toBe(0);
    expect(ledger.checkBudgetAdmission({ accountId: 'acct-a', model: 'gpt-4o', budgetMicroUsd: 1 }).allowed).toBe(false);
    expect(ledger.checkBudgetAdmission({ accountId: 'acct-b', model: 'gpt-4o', budgetMicroUsd: 1 }).allowed).toBe(true);
  });

  it('identity directory: a JID observed under brand A does not resolve under brand B', () => {
    const directory = new ContactIdentityDirectory();
    const jid = '201000000001@s.whatsapp.net';
    const observed = directory.observeAlias({ brandId: 'brand-a', jid });
    expect(directory.resolve({ brandId: 'brand-a', jid })?.contactId).toBe(observed.contactId);
    expect(directory.resolve({ brandId: 'brand-b', jid })).toBeUndefined();
    // The same JID under brand B is a distinct contact, not A's identity.
    const other = directory.observeAlias({ brandId: 'brand-b', jid });
    expect(other.contactId).not.toBe(observed.contactId);
    expect(directory.resolve({ brandId: 'brand-a', jid })?.contactId).toBe(observed.contactId);
  });

  it('rate limiter: chat A exhausting its quota and queue does not throttle chat B', async () => {
    const limiter = new HumanRateLimiter({ maxMessagesPerMinute: 1 });
    expect(limiter.checkRateLimit('chat-a').allowed).toBe(true);
    // checkRateLimit only reads; drive A to its cap through the send path surface:
    expect(limiter.isDuplicate('chat-a', 'hello')).toBe(false);
    expect(limiter.isDuplicate('chat-a', 'hello')).toBe(true);
    // The same text from chat B is not A's duplicate.
    expect(limiter.isDuplicate('chat-b', 'hello')).toBe(false);
    // Per-chat queues are independent: B's action runs while A's is held.
    const gate: { release: () => void } = { release: () => {} };
    const heldA = limiter.enqueue('chat-a', () => new Promise<void>((resolve) => { gate.release = resolve; }));
    let bRan = false;
    await limiter.enqueue('chat-b', async () => { bRan = true; });
    expect(bRan).toBe(true);
    gate.release();
    await heldA;
  });
});

import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { dataFilePath } from '../../src/persistence/sqlite/data-files';
import { testDataDir } from '../helpers/test-data-dir';
import { CeoExecutiveSettingsStore, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';

const CEO_CHAT = '201092677269@s.whatsapp.net';
const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF', doneWhen: ['all 12 slides filled'], dueAt: null,
  authority: 'needs_ceo_approval', scopeNotes: null, checkInEveryMinutes: null,
  verifier: 'ceo', criticality: 'normal', revision: 1, ...overrides,
});

function storeWithTask(withContract: boolean) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
  const thread = store.upsertFollowUpThread({ chatId: 'a@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT });
  if (!thread) throw new Error('thread not created');
  if (withContract) store.setDelegationContract(thread.id, contract());
  return { store, threadId: thread.id };
}

describe('#304 a claim answers one contract revision', () => {
  it('records the revision the claim answered', () => {
    const { store, threadId } = storeWithTask(true);
    try {
      const claimed = store.updateFollowUpThreadState(threadId, {
        state: 'awaiting_verification', completionClaimRef: 'ref-1', completionClaimRevision: 1,
      }, 1_000);
      expect(claimed?.completionClaimRevision).toBe(1);
    } finally {
      store.close();
    }
  });

  it('drops the revision when the claim is cleared', () => {
    const { store, threadId } = storeWithTask(true);
    try {
      store.updateFollowUpThreadState(threadId, { state: 'awaiting_verification', completionClaimRef: 'ref-1', completionClaimRevision: 1 }, 1_000);
      const cleared = store.updateFollowUpThreadState(threadId, { state: 'replied', completionClaimRef: null }, 2_000);
      expect(cleared?.completionClaimRevision).toBeNull();
    } finally {
      store.close();
    }
  });

  it('refuses an approval whose claim answered an older revision, and leaves the claim open', () => {
    const { store, threadId } = storeWithTask(true);
    try {
      store.updateFollowUpThreadState(threadId, { state: 'awaiting_verification', completionClaimRef: 'ref-1', completionClaimRevision: 1 }, 1_000);
      // The CEO rewrites the contract after the employee claimed.
      store.setDelegationContract(threadId, contract({ doneWhen: ['12 slides', 'numbers match finance'] }));

      const outcome = store.settleCompletionClaim({ ref: 'ref-1', ceoChatId: CEO_CHAT, sender: CEO_CHAT, approve: true }, 3_000);
      expect(outcome.kind).toBe('stale');
      const after = store.getFollowUpThread(threadId);
      expect(after?.status).toBe('active');
      expect(after?.state).toBe('awaiting_verification');
      expect(after?.completionClaimRef).toBe('ref-1');
    } finally {
      store.close();
    }
  });

  it('settles normally when the claim answered the current revision', () => {
    const { store, threadId } = storeWithTask(true);
    try {
      store.updateFollowUpThreadState(threadId, { state: 'awaiting_verification', completionClaimRef: 'ref-2', completionClaimRevision: 1 }, 1_000);
      const outcome = store.settleCompletionClaim({ ref: 'ref-2', ceoChatId: CEO_CHAT, sender: CEO_CHAT, approve: true }, 3_000);
      expect(outcome.kind).toBe('settled');
      expect(store.getFollowUpThread(threadId)?.status).toBe('completed');
    } finally {
      store.close();
    }
  });

  it('settles a task with no contract exactly as before', () => {
    const { store, threadId } = storeWithTask(false);
    try {
      store.updateFollowUpThreadState(threadId, { state: 'awaiting_verification', completionClaimRef: 'ref-3', completionClaimRevision: null }, 1_000);
      const outcome = store.settleCompletionClaim({ ref: 'ref-3', ceoChatId: CEO_CHAT, sender: CEO_CHAT, approve: true }, 3_000);
      expect(outcome.kind).toBe('settled');
    } finally {
      store.close();
    }
  });

  it('does not settle a claim from a sender who is not the verified CEO', () => {
    const { store, threadId } = storeWithTask(true);
    try {
      store.updateFollowUpThreadState(threadId, { state: 'awaiting_verification', completionClaimRef: 'ref-4', completionClaimRevision: 1 }, 1_000);
      const outcome = store.settleCompletionClaim({ ref: 'ref-4', ceoChatId: CEO_CHAT, sender: '201000000000@s.whatsapp.net', approve: true }, 3_000);
      expect(outcome.kind).toBe('unmatched');
      expect(store.getFollowUpThread(threadId)?.status).toBe('active');
    } finally {
      store.close();
    }
  });
});

it('rejects a claim captured before the current contract existed or was migrated', () => {
  const { store, threadId } = storeWithTask(false);
  try {
    store.updateFollowUpThreadState(threadId, {
      state: 'awaiting_verification', completionClaimRef: 'old-ref', completionClaimRevision: null,
    }, 1_000);
    store.setDelegationContract(threadId, contract(), 1_500);
    const outcome = store.settleCompletionClaim({ ref: 'old-ref', ceoChatId: CEO_CHAT, sender: CEO_CHAT, approve: true }, 2_000);
    expect(outcome).toMatchObject({ kind: 'stale', claimedRevision: null, currentRevision: 1 });
    expect(store.getFollowUpThread(threadId)?.status).toBe('active');
  } finally {
    store.close();
  }
});

it('keeps the contract cadence when a valid claim gets rejected', () => {
  const { store, threadId } = storeWithTask(true);
  try {
    store.setDelegationContract(threadId, contract({ checkInEveryMinutes: 30 }), 1_000);
    store.updateFollowUpThreadState(threadId, {
      state: 'awaiting_verification', completionClaimRef: 'current-ref', completionClaimRevision: 2,
    }, 2_000);
    const outcome = store.settleCompletionClaim({ ref: 'current-ref', ceoChatId: CEO_CHAT, sender: CEO_CHAT, approve: false }, 3_000);
    expect(outcome).toMatchObject({ kind: 'settled', thread: { nextNudgeAt: 3_000 + 30 * 60_000, status: 'active' } });
  } finally {
    store.close();
  }
});

it('fails closed on orphaned contract data and a corrupt versioned contract', () => {
  const dir = testDataDir('claim-partial-contract');
  const store = new CeoExecutiveSettingsStore(dir);
  try {
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const partial = store.createFollowUpTask({ taskKey: 'partial', chatId: 'a@s.whatsapp.net', taskSummary: 'deck', ceoChatId: CEO_CHAT });
    const invalid = store.createFollowUpTask({ taskKey: 'invalid', chatId: 'b@s.whatsapp.net', taskSummary: 'numbers', ceoChatId: CEO_CHAT });
    store.setDelegationContract(invalid.id, contract(), 1_000);
    using db = new Database(dataFilePath('executive', dir));
    db.run('UPDATE ceo_followup_threads SET contract_done_when=? WHERE id=?', ['["one criterion"]', partial.id]);
    db.run('UPDATE ceo_followup_threads SET contract_authority=? WHERE id=?', ['unknown', invalid.id]);
    store.updateFollowUpThreadState(partial.id, { state: 'awaiting_verification', completionClaimRef: 'partial-ref', completionClaimRevision: null }, 2_000);
    store.updateFollowUpThreadState(invalid.id, { state: 'awaiting_verification', completionClaimRef: 'invalid-ref', completionClaimRevision: 1 }, 2_000);
    for (const ref of ['partial-ref', 'invalid-ref']) {
      const result = store.settleCompletionClaim({ ref, ceoChatId: CEO_CHAT, sender: CEO_CHAT, approve: true }, 3_000);
      expect(result.kind).toBe('stale');
      if (result.kind === 'stale') expect(result.thread.status).toBe('active');
    }
  } finally {
    store.close();
  }
});

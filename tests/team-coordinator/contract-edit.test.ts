import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore, type CeoFollowUpThread, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';

function requireThread(thread: CeoFollowUpThread | undefined): CeoFollowUpThread {
  if (!thread) throw new Error('expected the store to return the thread');
  return thread;
}

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled'],
  dueAt: 1_900_000,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: null,
  verifier: 'ceo',
  criticality: 'normal',
  revision: 1,
  ...overrides,
});

const editInput = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled'],
  dueAt: 1_900_000,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: null,
  verifier: 'ceo',
  criticality: 'normal',
  ...overrides,
});

function storeWithThread(): { store: CeoExecutiveSettingsStore; thread: CeoFollowUpThread } {
  const store = new CeoExecutiveSettingsStore(':memory:');
  const thread = requireThread(store.upsertFollowUpThread({
    chatId: 'sara@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net',
  }));
  store.setDelegationContract(thread.id, contract(), 1_000);
  return { store, thread: requireThread(store.getFollowUpThread(thread.id)) };
}

describe('#304 editing a contract from the panel', () => {
  it('bumps the revision, names the changed fields, and audits in the same write', () => {
    const { store, thread } = storeWithThread();
    try {
      const result = store.editDelegationContract(thread.id, editInput({ dueAt: 2_000_000, criticality: 'high' }), 1, 5_000);
      expect(result.kind).toBe('updated');
      if (result.kind !== 'updated') return;
      expect(result.revision).toBe(2);
      expect(result.previousRevision).toBe(1);
      expect(result.changedFields.toSorted()).toEqual(['criticality', 'dueAt']);
      expect(result.thread.contract?.dueAt).toBe(2_000_000);

      const history = store.listContractHistory(thread.id);
      expect(history[0]).toMatchObject({ revision: 2, previousRevision: 1, actor: 'panel', createdAt: 5_000 });
      expect(history[0]?.changedFields.toSorted()).toEqual(['criticality', 'dueAt']);
      expect(history[0]?.contract.dueAt).toBe(2_000_000);
    } finally {
      store.close();
    }
  });

  it('refuses a stale editor instead of overwriting a newer revision', () => {
    const { store, thread } = storeWithThread();
    try {
      store.editDelegationContract(thread.id, editInput({ dueAt: 2_000_000 }), 1, 5_000);
      const stale = store.editDelegationContract(thread.id, editInput({ dueAt: 3_000_000 }), 1, 6_000);
      expect(stale).toEqual({ kind: 'conflict', currentRevision: 2 });
      expect(store.getFollowUpThread(thread.id)?.contract?.dueAt).toBe(2_000_000);
      expect(store.listContractHistory(thread.id)).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it('writes nothing when the edit is invalid', () => {
    const { store, thread } = storeWithThread();
    try {
      const before = store.listContractHistory(thread.id).length;
      const result = store.editDelegationContract(thread.id, editInput({ doneWhen: [] }), 1, 5_000);
      expect(result.kind).toBe('invalid');
      expect(store.getFollowUpThread(thread.id)?.contract?.revision).toBe(1);
      expect(store.listContractHistory(thread.id)).toHaveLength(before);
    } finally {
      store.close();
    }
  });

  it('applies the criticality floor on edit, so a low label cannot hide money work', () => {
    const { store, thread } = storeWithThread();
    try {
      const result = store.editDelegationContract(
        thread.id, editInput({ deliverable: 'pay the vendor invoice', criticality: 'low', verifier: 'none' }), 1, 5_000,
      );
      expect(result.kind).toBe('updated');
      if (result.kind !== 'updated') return;
      expect(result.thread.contract?.criticality).toBe('high');
      expect(result.thread.contract?.verifier).toBe('ceo');
      expect(result.changedFields).toContain('criticality');
    } finally {
      store.close();
    }
  });

  it('creates a contract on a contract-less thread only from revision zero', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const thread = requireThread(store.upsertFollowUpThread({
        chatId: 'omar@s.whatsapp.net', taskSummary: 'budget', ceoChatId: 'ceo@s.whatsapp.net',
      }));
      expect(store.editDelegationContract(thread.id, editInput(), 3, 5_000).kind).toBe('conflict');
      const created = store.editDelegationContract(thread.id, editInput(), 0, 5_000);
      expect(created.kind).toBe('updated');
      if (created.kind !== 'updated') return;
      expect(created.revision).toBe(1);
      expect(created.thread.contract?.deliverable).toBe('final deck PDF in the shared folder');
    } finally {
      store.close();
    }
  });

  it('rejects a roster-member verifier on the panel edit, since only the CEO can settle today', () => {
    const { store, thread } = storeWithThread();
    try {
      const member = store.upsertRosterMember({ name: 'Mona', role: 'finance', phone: '+201111104875' });
      const result = store.editDelegationContract(thread.id, editInput({ verifier: { rosterMemberId: member.id } }), 1, 6_000);
      expect(result.kind).toBe('invalid');
      if (result.kind === 'invalid') expect(result.error).toContain('roster member');
      expect(store.editDelegationContract(thread.id, editInput({ verifier: 'none' }), 1, 7_000).kind).toBe('updated');
    } finally {
      store.close();
    }
  });

  it('reschedules the next look when the cadence changes on a pending thread', () => {
    const { store, thread } = storeWithThread();
    try {
      store.updateSettings({ autoFollowUpEnabled: true, nudgeIntervalsMinutes: [180, 360] });
      store.updateFollowUpThreadState(thread.id, { state: 'pending', nextNudgeAt: 9_999_999 }, 4_000);
      const result = store.editDelegationContract(thread.id, editInput({ checkInEveryMinutes: 30 }), 1, 5_000);
      expect(result.kind).toBe('updated');
      if (result.kind !== 'updated') return;
      expect(result.thread.nextNudgeAt).toBe(5_000 + 30 * 60_000);
    } finally {
      store.close();
    }
  });

  it('leaves an ETA-committed thread on its agreed time when the cadence changes', () => {
    const { store, thread } = storeWithThread();
    try {
      store.updateFollowUpThreadState(thread.id, { state: 'eta_committed', etaAt: 8_000_000, nextNudgeAt: 8_100_000 }, 4_000);
      const result = store.editDelegationContract(thread.id, editInput({ checkInEveryMinutes: 30 }), 1, 5_000);
      expect(result.kind).toBe('updated');
      if (result.kind !== 'updated') return;
      expect(result.thread.nextNudgeAt).toBe(8_100_000);
      expect(result.thread.etaAt).toBe(8_000_000);
    } finally {
      store.close();
    }
  });

  it('reports an unknown thread without writing', () => {
    const { store } = storeWithThread();
    try {
      expect(store.editDelegationContract('missing@s.whatsapp.net', editInput(), 0, 5_000)).toEqual({ kind: 'not_found' });
    } finally {
      store.close();
    }
  });
});

describe('#304 re-briefing bookkeeping (AC4 for edits)', () => {
  it('marks the captured revision briefed, then an edit makes the thread due one update briefing', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const thread = requireThread(store.recordDirectDelegation({
        commandId: 'command:ceo:1', chatId: 'sara@s.whatsapp.net', employeeName: 'Sara',
        taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net', contract: contract(),
      }, 1_000));
      expect(thread.contractBriefedRevision).toBe(1);
      expect(store.listThreadsNeedingContractBriefing()).toEqual([]);

      store.editDelegationContract(thread.id, editInput({ dueAt: 2_000_000 }), 1, 5_000);
      const due = store.listThreadsNeedingContractBriefing();
      expect(due.map((entry) => entry.id)).toEqual([thread.id]);

      expect(store.markContractBriefed(thread.id, 2, 6_000)).toBe(true);
      expect(store.listThreadsNeedingContractBriefing()).toEqual([]);
      // A stale mark for the old revision never satisfies the new one.
      store.editDelegationContract(thread.id, editInput({ dueAt: 3_000_000 }), 2, 7_000);
      expect(store.markContractBriefed(thread.id, 2, 8_000)).toBe(false);
      expect(store.listThreadsNeedingContractBriefing()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('keeps the audit table and briefed column through migration 18', async () => {
    const { openDatabase } = await import('../../src/persistence/sqlite/datastore');
    const { readSchemaVersions } = await import('../../src/persistence/sqlite/migrations');
    const { dataFilePath } = await import('../../src/persistence/sqlite/data-files');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'contract-edit-'));
    const store = new CeoExecutiveSettingsStore(dir);
    try {
      const thread = requireThread(store.upsertFollowUpThread({
        chatId: 'sara@s.whatsapp.net', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net',
      }));
      store.setDelegationContract(thread.id, contract(), 1_000);
      const db = openDatabase(dataFilePath('executive', dir));
      try {
        const version = readSchemaVersions(db).find((entry) => entry.store === 'executive')?.version;
        expect(version).toBeGreaterThanOrEqual(18);
        expect(db.query('SELECT name FROM schema_migrations WHERE store = ? AND version = 18').get('executive'))
          .toEqual({ name: 'contract_audit_and_briefing' });
        const audit = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ceo_contract_audit'").get();
        expect(audit?.name).toBe('ceo_contract_audit');
        const briefed = db.query<{ name: string; notnull: number }, []>('PRAGMA table_info(ceo_followup_threads)').all()
          .find((column) => column.name === 'contract_briefed_revision');
        expect(briefed?.notnull).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

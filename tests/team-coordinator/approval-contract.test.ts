import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { testDataDir } from '../helpers/test-data-dir';
import { dataFilePath } from '../../src/persistence/sqlite/data-files';
import { CeoExecutiveSettingsStore, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF',
  doneWhen: ['all 12 slides filled'],
  dueAt: null,
  authority: 'needs_ceo_approval',
  scopeNotes: null,
  checkInEveryMinutes: 60,
  verifier: 'ceo',
  criticality: 'normal',
  revision: 1,
  ...overrides,
});

describe('#304 approval mode keeps the contract', () => {
  it('carries the contract from the waiting command to the follow-up that starts later', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.savePendingCommand({
        draftId: 'draft-1', chatId: 'a@s.whatsapp.net', employeeName: 'Sara',
        taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net', contract: contract(),
      }, 1_000);
      const started = store.syncPendingCommands(() => 'sent', 2_000);
      expect(started).toHaveLength(1);
      expect(started[0]?.contract).toMatchObject({
        deliverable: 'final deck PDF', doneWhen: ['all 12 slides filled'], checkInEveryMinutes: 60,
      });
    } finally {
      store.close();
    }
  });

  it('starts a command with no contract exactly as before', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.savePendingCommand({
        draftId: 'draft-2', chatId: 'b@s.whatsapp.net', employeeName: 'Sara',
        taskSummary: 'budget', ceoChatId: 'ceo@s.whatsapp.net',
      }, 1_000);
      const started = store.syncPendingCommands(() => 'sent', 2_000);
      expect(started).toHaveLength(1);
      expect(started[0]?.contract ?? null).toBeNull();
    } finally {
      store.close();
    }
  });

  it('keeps the time the command was given, not the time its draft was approved', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.savePendingCommand({
        draftId: 'draft-3', chatId: 'c@s.whatsapp.net', employeeName: 'Sara',
        taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net', contract: contract(),
      }, 1_000);
      const started = store.syncPendingCommands(() => 'sent', 9_000);
      expect(started[0]?.createdAt).toBe(1_000);
    } finally {
      store.close();
    }
  });

  it('does not start anything while the draft is still waiting, or when it was dropped', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.savePendingCommand({
        draftId: 'draft-4', chatId: 'd@s.whatsapp.net', employeeName: 'Sara',
        taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net', contract: contract(),
      }, 1_000);
      expect(store.syncPendingCommands(() => 'waiting', 2_000)).toHaveLength(0);
      expect(store.syncPendingCommands(() => 'dropped', 3_000)).toHaveLength(0);
      expect(store.getFollowUpThread('d@s.whatsapp.net')).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

it('holds a damaged contract without weakening approval rules or stopping independent commands', () => {
  const dir = testDataDir('approval-contract-fail-closed');
  const store = new CeoExecutiveSettingsStore(dir);
  try {
    store.updateSettings({ autoFollowUpEnabled: true, nudgeIntervalsMinutes: [180] });
    const base = { employeeName: 'Sam', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net', contract: contract() };
    store.savePendingCommand({ ...base, draftId: 'bad-json', chatId: 'bad@s.whatsapp.net' }, 1_000);
    store.savePendingCommand({ ...base, draftId: 'bad-authority', chatId: 'invalid@s.whatsapp.net' }, 1_001);
    store.savePendingCommand({ ...base, draftId: 'good', chatId: 'good@s.whatsapp.net' }, 1_002);
    using db = new Database(dataFilePath('executive', dir));
    db.run('UPDATE ceo_pending_commands SET contract_json=? WHERE draft_id=?', ['{invalid', 'bad-json']);
    db.run('UPDATE ceo_pending_commands SET contract_json=? WHERE draft_id=?', [JSON.stringify({ ...contract(), authority: 'broken' }), 'bad-authority']);
    const started = store.syncPendingCommands(() => 'sent', 2_000);
    expect(started.map(t => t.chatId)).toEqual(['good@s.whatsapp.net']);
    expect(started[0]?.contract?.authority).toBe('needs_ceo_approval');
    expect(started[0]?.nextNudgeAt).toBe(2_000 + 60 * 60_000);
    expect(store.hasPendingCommand('bad@s.whatsapp.net')).toBe(true);
    expect(store.hasPendingCommand('invalid@s.whatsapp.net')).toBe(true);
    expect(store.syncPendingCommands(id => id === 'bad-json' ? 'dropped' : 'sent', 3_000)).toHaveLength(0);
    expect(store.hasPendingCommand('bad@s.whatsapp.net')).toBe(false);
  } finally {
    store.close();
  }
});

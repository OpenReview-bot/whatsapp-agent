import { describe, expect, it } from 'bun:test';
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

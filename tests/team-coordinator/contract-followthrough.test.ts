import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore, firstIntervalMinutes, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { renderVerificationRequest } from '../../src/agent/team-coordinator/executive/completion-verification';

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF',
  doneWhen: ['all 12 slides filled', 'numbers match finance'],
  dueAt: null,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: 30,
  verifier: 'ceo',
  criticality: 'normal',
  revision: 2,
  ...overrides,
});

describe('#304 the contract changes what happens after it is stored', () => {
  it('uses the task cadence instead of the global one, and falls back when there is none', () => {
    expect(firstIntervalMinutes({ nudgeIntervalsMinutes: [180, 360] }, contract())).toBe(30);
    expect(firstIntervalMinutes({ nudgeIntervalsMinutes: [180, 360] }, contract({ checkInEveryMinutes: null }))).toBe(180);
    expect(firstIntervalMinutes({ nudgeIntervalsMinutes: [180, 360] }, null)).toBe(180);
    expect(firstIntervalMinutes({ nudgeIntervalsMinutes: [] }, contract({ checkInEveryMinutes: null }))).toBe(180);
  });

  it('gives a delegated task its first look on the contract cadence', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const now = 1_000_000;
      store.updateSettings({ autoFollowUpEnabled: true, nudgeIntervalsMinutes: [180, 360] });
      store.recordDirectDelegation({
        commandId: 'command:ceo:1', chatId: 'a@s.whatsapp.net', employeeName: 'Sara',
        taskSummary: 'Q1 deck', ceoChatId: 'ceo@s.whatsapp.net', contract: contract(),
      }, now);
      const thread = store.getFollowUpThread('a@s.whatsapp.net');
      expect(thread?.nextNudgeAt).toBe(now + 30 * 60_000);
      expect(thread?.contract?.revision).toBe(1);
    } finally {
      store.close();
    }
  });

  it('keeps the global cadence for a task with no contract', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const now = 2_000_000;
      store.updateSettings({ autoFollowUpEnabled: true, nudgeIntervalsMinutes: [180, 360] });
      store.upsertFollowUpThread({ chatId: 'b@s.whatsapp.net', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net' }, now);
      expect(store.getFollowUpThread('b@s.whatsapp.net')?.nextNudgeAt).toBe(now + 180 * 60_000);
    } finally {
      store.close();
    }
  });

  it('puts the done criteria and the revision in front of the verifier', () => {
    const text = renderVerificationRequest({
      locale: 'ar-EG', label: 'Sara (+201111104875)', task: 'Q1 deck', claim: 'خلصت', ref: 'ref-1', evidence: null,
      contract: { doneWhen: ['all 12 slides filled', 'numbers match finance'], revision: 2 },
    });
    expect(text).toContain('معايير الإنجاز');
    expect(text).toContain('all 12 slides filled');
    expect(text).toContain('2');
  });

  it('leaves the request unchanged when the task has no contract', () => {
    const text = renderVerificationRequest({
      locale: 'ar-EG', label: 'Sara', task: 'Q1 deck', claim: null, ref: 'ref-1', evidence: null, contract: null,
    });
    expect(text).not.toContain('معايير الإنجاز');
    expect(text).toContain('بانتظار مراجعتك');
  });
});

it('does not turn corrupted contract cadence into an immediate or unbounded nudge', () => {
  for (const value of [0.5, 4, 10_081, Number.MAX_SAFE_INTEGER]) {
    expect(firstIntervalMinutes({ nudgeIntervalsMinutes: [180] }, contract({ checkInEveryMinutes: value }))).toBe(180);
  }
});

it('keeps the missing-evidence notice separate from the completion criteria', () => {
  const text = renderVerificationRequest({
    locale: 'en', label: 'Sara', task: 'Deck', claim: 'Done', ref: 'ref-1',
    evidence: { files: [], links: [], messagesSinceStart: 1 },
    contract: { doneWhen: ['Budget reconciled'], revision: 2 },
  });
  expect(text).toContain('Budget reconciled');
  expect(text).toContain('No attachments or links');
});

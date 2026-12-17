import { describe, expect, it } from 'bun:test';
import { decideDueNudge, type NudgeDueInput } from '../../src/agent/team-coordinator/executive/nudge-disposition';

// #289: a due nudge is decided from the thread and the conversation, with no model call, and the
// decision is one of four things. The clock is injected, so every case is exact.
const NOW = new Date(2026, 11, 15, 12, 0, 0).getTime();
const MINUTE = 60_000;

const base: NudgeDueInput = {
  thread: { status: 'active' as const, state: 'replied' as const, blockerReason: null, etaAt: null, updatedAt: NOW - 3 * 60 * MINUTE, snoozedUntil: null, taskSummary: 'Q1 deck' },
  scanRevision: NOW - 3 * 60 * MINUTE,
  now: NOW,
  recentEmployeeMessages: [],
  recentCeoMessages: [],
  quietWindowMs: 30 * MINUTE,
};

describe('decideDueNudge (#289)', () => {
  it.each([
    {
      name: 'sends when nothing happened since the scan',
      input: {},
      expected: { kind: 'send' },
    },
    {
      name: 'waits while the employee wrote inside the quiet window',
      input: { recentEmployeeMessages: [{ at: NOW - 5 * MINUTE, text: 'شغال عليها' }] },
      expected: { kind: 'wait', until: NOW - 5 * MINUTE + 30 * MINUTE },
    },
    {
      name: 'waits while the CEO just wrote to the employee',
      input: { recentCeoMessages: [{ at: NOW - 2 * MINUTE }] },
      expected: { kind: 'wait', until: NOW - 2 * MINUTE + 30 * MINUTE },
    },
    {
      name: 'sends when the last message is older than the quiet window',
      input: { recentEmployeeMessages: [{ at: NOW - 45 * MINUTE, text: 'شغال عليها' }] },
      expected: { kind: 'send' },
    },
    {
      name: 'waits for an agreed time that has not arrived',
      input: { thread: { ...base.thread, state: 'eta_committed' as const, etaAt: NOW + 2 * 60 * MINUTE } },
      expected: { kind: 'wait', until: NOW + 2 * 60 * MINUTE + 30 * MINUTE },
    },
    {
      name: 'revises the nudge around a blocker the employee reported',
      input: { thread: { ...base.thread, state: 'blocked' as const, blockerReason: 'مستني ملف من المالية' } },
      expected: { kind: 'revise', blocker: 'مستني ملف من المالية' },
    },
    {
      name: 'withdraws when the task is no longer active',
      input: { thread: { ...base.thread, status: 'completed' as const, state: 'completed' as const } },
      expected: { kind: 'withdraw' },
    },
    {
      name: 'withdraws when the thread changed after the scan',
      input: { thread: { ...base.thread, updatedAt: NOW - 60 * MINUTE } },
      expected: { kind: 'withdraw', reason: 'the thread changed after the scan' },
    },
  ])('$name', ({ input, expected }) => {
    const disposition = decideDueNudge({ ...base, ...input });
    expect(disposition).toMatchObject(expected);
  });

  it('explains every disposition, so the CEO is never left guessing why a follow-up did not arrive', () => {
    for (const input of [
      base,
      { ...base, recentEmployeeMessages: [{ at: NOW - MINUTE, text: 'تمام' }] },
      { ...base, thread: { ...base.thread, state: 'blocked' as const, blockerReason: 'مستني ملف' } },
      { ...base, thread: { ...base.thread, status: 'completed' as const } },
    ] satisfies NudgeDueInput[]) {
      expect(decideDueNudge(input).reason.length).toBeGreaterThan(0);
    }
  });
});

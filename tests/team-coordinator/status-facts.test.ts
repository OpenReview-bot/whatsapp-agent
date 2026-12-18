import { describe, expect, it } from 'bun:test';
import { executiveMessages } from '../../src/agent/team-coordinator/executive/message-templates';
import { buildStatusFacts, fallbackStatusAnswer, renderStatusFacts, ungroundedTimeClaims } from '../../src/agent/team-coordinator/executive/status-facts';

// #307: a status answer may only say what the store holds.

const NOW = new Date(2026, 11, 16, 16, 0, 0).getTime();
const HOUR = 3_600_000;
const MINUTE = 60_000;
const messages = executiveMessages('en');

const thread = (overrides: Partial<Parameters<typeof buildStatusFacts>[0][number]> = {}) => ({
  label: 'Sara (+201111104875)',
  taskSummary: 'campaign brief',
  state: 'pending' as const,
  createdAt: NOW - 5 * HOUR,
  lastEmployeeReplyAt: null as number | null,
  etaAt: null as number | null,
  blockerReason: null as string | null,
  ...overrides
});

describe('the facts behind a status answer (#307)', () => {
  it('names the last reply with its wall-clock time instead of leaving it to the model', () => {
    const [fact] = buildStatusFacts([thread({ lastEmployeeReplyAt: NOW - 2 * HOUR })], NOW, null, messages);
    expect(fact?.promptLine).toContain('Last inbound reply: 14:00 (2h ago)');
    expect(fact?.fallback).toContain('14:00');
  });

  it('says there is no reply, anchored to when the task went out', () => {
    const [fact] = buildStatusFacts([thread()], NOW, null, messages);
    expect(fact?.promptLine).toContain('Last inbound reply: none (no reply since 11:00)');
    expect(fact?.fallback).toContain('11:00');
  });

  it('states an ETA that passed as passed, and one ahead as ahead', () => {
    const [passed] = buildStatusFacts([thread({ etaAt: NOW - 3 * HOUR })], NOW, null, messages);
    expect(passed?.promptLine).toContain('Agreed ETA: 13:00 (passed 3h ago)');
    const [ahead] = buildStatusFacts([thread({ etaAt: NOW + 2 * HOUR })], NOW, null, messages);
    expect(ahead?.promptLine).toContain('Agreed ETA: 18:00 (in 2h)');
  });

  it('says when no ETA was agreed rather than inventing one', () => {
    const [fact] = buildStatusFacts([thread()], NOW, null, messages);
    expect(fact?.promptLine).toContain('Agreed ETA: none agreed');
  });

  it('carries the blocker the employee reported, and none when there is none', () => {
    const [withBlocker] = buildStatusFacts([thread({ blockerReason: 'waiting on the design file' })], NOW, null, messages);
    expect(withBlocker?.promptLine).toContain('Blocker reported: waiting on the design file');
    expect(withBlocker?.fallback).toContain('waiting on the design file');
    const [without] = buildStatusFacts([thread()], NOW, null, messages);
    expect(without?.promptLine).toContain('Blocker reported: none');
  });

  it('says the store holds nothing when no thread is tracked', () => {
    const facts = buildStatusFacts([], NOW, null, messages);
    expect(renderStatusFacts(facts)).toContain('No tracked follow-up threads');
    expect(fallbackStatusAnswer(facts)).toContain('No tracked follow-up threads');
  });

  it('gives one fallback answer per tracked thread', () => {
    const facts = buildStatusFacts([thread(), thread({ label: 'Omar (+201111104876)', lastEmployeeReplyAt: NOW - 30 * MINUTE })], NOW, null, messages);
    const answer = fallbackStatusAnswer(facts);
    expect(answer).toContain('Sara');
    expect(answer).toContain('Omar');
  });
});

describe('catching a time the facts do not support (#307)', () => {
  const facts = buildStatusFacts([thread({ lastEmployeeReplyAt: NOW - 2 * HOUR })], NOW, null, messages);
  const allowed = facts;

  it('accepts a phrasing built from the facts', () => {
    expect(ungroundedTimeClaims('Sara replied at 14:00, about 2h ago.', allowed)).toEqual([]);
  });

  it('rejects a clock time the facts never mention', () => {
    expect(ungroundedTimeClaims('Sara replied at 11:45.', allowed)).toEqual(['11:45']);
  });

  it('rejects a duration the facts never mention', () => {
    expect(ungroundedTimeClaims('No reply for 5 hours now.', allowed)).toEqual(['5 hours']);
  });

  it('does not treat a valid duration quantity as support for a different unit', () => {
    expect(ungroundedTimeClaims('Sara replied 2 days ago.', allowed)).toEqual(['2 days']);
    expect(ungroundedTimeClaims('سارة ردت منذ ٢ يوم', allowed)).toEqual(['2 يوم']);
  });

  it('reads Arabic-Indic digits the same way', () => {
    expect(ungroundedTimeClaims('سارة ردت الساعة ١١:٤٥', allowed)).toEqual(['11:45']);
    expect(ungroundedTimeClaims('سارة ردت الساعة ١٤:٠٠', allowed)).toEqual([]);
  });
});

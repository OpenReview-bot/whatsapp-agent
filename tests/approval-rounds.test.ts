import { describe, expect, it } from 'bun:test';
import { applyRoundEvent, readClientAnswer, readSatisfaction, type Deliverable, type RoundOutcome } from '../src/domain/approval-rounds';

const HOUR = 3_600_000;
const draft: Deliverable = {
  id: 'dl_1', chatId: '201000000931@s.whatsapp.net', title: 'Logo, first concepts', includedRounds: 2,
  status: 'draft', round: 0, changeRounds: 0, clientWaitMs: 0, updatedAt: 0,
};
function ok(outcome: RoundOutcome): Deliverable & { scopeChange?: boolean } {
  if (!outcome.ok) throw new Error(outcome.reason);
  return { ...outcome.deliverable, scopeChange: outcome.scopeChange };
}

describe('client approval rounds (#931)', () => {
  it('reads an approval only as a whole reply, and a change request with its note', () => {
    expect(readClientAnswer('موافق')).toEqual({ kind: 'approve' });
    expect(readClientAnswer('Approved.')).toEqual({ kind: 'approve' });
    expect(readClientAnswer('تعديل: كبّر اللوجو شوية')).toEqual({ kind: 'changes', note: 'تعديل: كبّر اللوجو شوية' });
    expect(readClientAnswer('changes - darker blue')).toMatchObject({ kind: 'changes' });
    expect(readClientAnswer('approved but make it darker')).toMatchObject({ kind: 'changes' });
    expect(readClientAnswer('موافق بس غير اللون')).toMatchObject({ kind: 'changes' });
    expect(readClientAnswer('هبص عليه بالليل')).toEqual({ kind: 'none' });
  });

  it('does not take words that also answer other questions as an approval', () => {
    expect(readClientAnswer('confirm')).toEqual({ kind: 'none' });
    expect(readClientAnswer('تمام كده')).toEqual({ kind: 'none' });
    const awaiting = ok(applyRoundEvent(draft, { type: 'request', now: 0 }));
    expect(applyRoundEvent(awaiting, { type: 'answer', answer: readClientAnswer('confirm'), now: 1 })).toEqual({ ok: false, reason: 'no_answer' });
  });

  it('keeps mixed feedback as a change request with the whole reply as its note', () => {
    expect(readClientAnswer('approved; use darker blue')).toEqual({ kind: 'changes', note: 'approved; use darker blue' });
    expect(readClientAnswer('معتمد مع تكبير الخط')).toMatchObject({ kind: 'changes' });
  });

  it('takes back a request that never reached the client, round and wait included', () => {
    const first = ok(applyRoundEvent(draft, { type: 'request', now: 0 }));
    const taken = ok(applyRoundEvent(first, { type: 'withdraw', now: 5 }));
    expect(taken).toMatchObject({ status: 'draft', round: 0, clientWaitMs: 0 });
    expect(taken.awaitingSince).toBeUndefined();
    const changed = ok(applyRoundEvent(first, { type: 'answer', answer: { kind: 'changes', note: 'x' }, now: 1 }));
    const second = ok(applyRoundEvent(changed, { type: 'request', now: 2 }));
    expect(ok(applyRoundEvent(second, { type: 'withdraw', now: 3 }))).toMatchObject({ status: 'changes_requested', round: 1, changeRounds: 1 });
    expect(applyRoundEvent(draft, { type: 'withdraw', now: 1 })).toEqual({ ok: false, reason: 'not_awaiting' });
  });

  it('reads a 0 to 10 satisfaction answer in either digit set', () => {
    expect(readSatisfaction('9')).toBe(9);
    expect(readSatisfaction('٨ من 10')).toBe(8);
    expect(readSatisfaction('10/10')).toBe(10);
    expect(readSatisfaction('11')).toBeUndefined();
    expect(readSatisfaction('good')).toBeUndefined();
  });

  it('counts rounds, pauses on the client, and opens a scope change past the included rounds', () => {
    let deliverable = ok(applyRoundEvent(draft, { type: 'request', now: 0 }));
    expect(deliverable).toMatchObject({ status: 'awaiting_client', round: 1, awaitingSince: 0 });
    expect(applyRoundEvent(deliverable, { type: 'request', now: 1 })).toEqual({ ok: false, reason: 'already_awaiting' });
    deliverable = ok(applyRoundEvent(deliverable, { type: 'answer', answer: { kind: 'changes', note: 'x' }, now: 5 * HOUR }));
    expect(deliverable).toMatchObject({ status: 'changes_requested', changeRounds: 1, clientWaitMs: 5 * HOUR, scopeChange: false });
    expect(deliverable.awaitingSince).toBeUndefined();
    deliverable = ok(applyRoundEvent(deliverable, { type: 'request', now: 6 * HOUR }));
    deliverable = ok(applyRoundEvent(deliverable, { type: 'answer', answer: { kind: 'changes', note: 'y' }, now: 7 * HOUR }));
    expect(deliverable).toMatchObject({ changeRounds: 2, clientWaitMs: 6 * HOUR, scopeChange: false });
    deliverable = ok(applyRoundEvent(deliverable, { type: 'request', now: 8 * HOUR }));
    deliverable = ok(applyRoundEvent(deliverable, { type: 'answer', answer: { kind: 'changes', note: 'z' }, now: 9 * HOUR }));
    expect(deliverable).toMatchObject({ round: 3, changeRounds: 3, scopeChange: true });
  });

  it('approves, then takes one satisfaction score, and refuses anything after closing', () => {
    let deliverable = ok(applyRoundEvent(draft, { type: 'request', now: 0 }));
    expect(applyRoundEvent(deliverable, { type: 'satisfaction', score: 9, now: 1 })).toEqual({ ok: false, reason: 'not_approved' });
    expect(applyRoundEvent(deliverable, { type: 'answer', answer: { kind: 'none' }, now: 1 })).toEqual({ ok: false, reason: 'no_answer' });
    deliverable = ok(applyRoundEvent(deliverable, { type: 'answer', answer: { kind: 'approve' }, now: 2 * HOUR }));
    expect(deliverable).toMatchObject({ status: 'approved', clientWaitMs: 2 * HOUR });
    for (const score of [11, -1, 7.5, Number.NaN]) {
      expect(applyRoundEvent(deliverable, { type: 'satisfaction', score, now: 3 * HOUR })).toEqual({ ok: false, reason: 'invalid_score' });
    }
    deliverable = ok(applyRoundEvent(deliverable, { type: 'satisfaction', score: 9, now: 3 * HOUR }));
    expect(deliverable.satisfaction).toBe(9);
    expect(applyRoundEvent(deliverable, { type: 'satisfaction', score: 3, now: 4 * HOUR })).toEqual({ ok: false, reason: 'already_rated' });
    expect(applyRoundEvent(deliverable, { type: 'request', now: 4 * HOUR })).toEqual({ ok: false, reason: 'already_closed' });
  });

  it('cancels an open request and keeps the time already spent waiting', () => {
    const waiting = ok(applyRoundEvent(draft, { type: 'request', now: 0 }));
    expect(ok(applyRoundEvent(waiting, { type: 'cancel', now: HOUR }))).toMatchObject({ status: 'cancelled', clientWaitMs: HOUR });
  });
});

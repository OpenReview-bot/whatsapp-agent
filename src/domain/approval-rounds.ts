import { normalizeAlif, normalizeNumerals, normalizeTaaMarbuta, normalizeYaa, removeDiacritics } from './arabic-normalizer';

/**
 * #931: an owner asks a client to approve one deliverable in the chat, and the client answers with a
 * keyword: approve, or ask for changes. Each request is a round. While a request is open the team's
 * clock waits on the client; past the agreed number of change rounds, the owner gets a scope-change
 * draft to review, never an automatic message. After approval the owner may ask one 0 to 10
 * satisfaction question. Every request is owner-initiated and goes out through the send ledger.
 * Inspired by matheusmongarde/zapflow (MIT).
 */
export type DeliverableStatus = 'draft' | 'awaiting_client' | 'changes_requested' | 'approved' | 'cancelled';

export interface Deliverable {
  readonly id: string;
  readonly chatId: string;
  readonly title: string;
  /** Change rounds included in the agreement; one more opens a scope-change draft for the owner. */
  readonly includedRounds: number;
  readonly status: DeliverableStatus;
  /** Approval requests sent so far; the first request is round 1. */
  readonly round: number;
  /** Change requests the client made so far. */
  readonly changeRounds: number;
  /** When the open request went out; the team clock is paused from here until the client answers. */
  readonly awaitingSince?: number;
  /** Time spent waiting on the client across all rounds, so deadlines can be pushed by it. */
  readonly clientWaitMs: number;
  readonly satisfaction?: number;
  readonly updatedAt: number;
}

export type ClientAnswer = { kind: 'approve' } | { kind: 'changes'; note: string } | { kind: 'none' };

const fold = (text: string): string =>
  normalizeTaaMarbuta(normalizeYaa(normalizeAlif(removeDiacritics(normalizeNumerals(text))))).toLowerCase().replace(/\s+/g, ' ').trim();

/** Whole replies that approve. Words like "confirm" or "تمام كده" also answer other questions, so they don't count. */
const APPROVE = new Set([
  'موافق', 'موافقه', 'اوافق', 'معتمد', 'اعتمد', 'اعتمدت', 'تمام اعتمد', 'اوكي اعتمد',
  'approve', 'approved', 'i approve', 'ok approved', 'approved, thanks', 'looks good, approved',
]);
const APPROVAL_WORD = /(approv|موافق|اعتمد|معتمد)/u;
const CHANGES = /^(تعديل|تعديلات|عدل|عدلوا|محتاج تعديل|عايز تعديل|عاوز تعديل|عندي تعديل|changes?|change request|adjust|revise|revision|needs changes)(?![\p{L}])\s*[:،,-]?\s*/u;
const MAX_NOTE = 500;

/**
 * Reads the client's reply to an open request. Approval must be the whole reply, so any other reply
 * with an approval word ("approved but change the colour") is a change request; a change request may carry its note after the keyword.
 */
export function readClientAnswer(text: string): ClientAnswer {
  const folded = fold(text).replace(/[.!؟?]+$/u, '').trim();
  if (APPROVE.has(folded)) return { kind: 'approve' };
  const change = CHANGES.exec(folded);
  if (change) return { kind: 'changes', note: text.trim().slice(0, MAX_NOTE) };
  // An approval word with anything more ("approved; use darker blue") is read as a change request, so
  // the feedback is kept and the owner decides.
  if (APPROVAL_WORD.test(folded)) return { kind: 'changes', note: text.trim().slice(0, MAX_NOTE) };
  return { kind: 'none' };
}

/** A 0 to 10 answer to the satisfaction question, or none. */
export function readSatisfaction(text: string): number | undefined {
  const folded = fold(text);
  const match = /^(\d{1,2})(\s*(\/|من)\s*10)?$/u.exec(folded);
  if (!match) return undefined;
  const value = Number(match[1]);
  return value >= 0 && value <= 10 ? value : undefined;
}

export type RoundEvent =
  | { type: 'request'; now: number }
  | { type: 'answer'; answer: ClientAnswer; now: number }
  | { type: 'cancel'; now: number }
  /** Takes back an open request that never reached the client: its draft was dropped or not saved. */
  | { type: 'withdraw'; now: number }
  | { type: 'satisfaction'; score: number; now: number };

export type RoundOutcome =
  | { ok: true; deliverable: Deliverable; scopeChange: boolean }
  | { ok: false; reason: 'not_awaiting' | 'already_awaiting' | 'already_closed' | 'not_approved' | 'already_rated' | 'no_answer' | 'invalid_score' };

const waited = (deliverable: Deliverable, now: number): number =>
  deliverable.awaitingSince === undefined ? deliverable.clientWaitMs : deliverable.clientWaitMs + Math.max(0, now - deliverable.awaitingSince);

/** One step of a deliverable's approval rounds. */
export function applyRoundEvent(deliverable: Deliverable, event: RoundEvent): RoundOutcome {
  const closed = deliverable.status === 'approved' || deliverable.status === 'cancelled';
  if (event.type === 'satisfaction') {
    if (deliverable.status !== 'approved') return { ok: false, reason: 'not_approved' };
    if (deliverable.satisfaction !== undefined) return { ok: false, reason: 'already_rated' };
    if (!Number.isInteger(event.score) || event.score < 0 || event.score > 10) return { ok: false, reason: 'invalid_score' };
    return { ok: true, scopeChange: false, deliverable: { ...deliverable, satisfaction: event.score, updatedAt: event.now } };
  }
  if (closed) return { ok: false, reason: 'already_closed' };
  if (event.type === 'cancel') {
    const { awaitingSince: _paused, ...rest } = deliverable;
    return { ok: true, scopeChange: false, deliverable: { ...rest, status: 'cancelled', clientWaitMs: waited(deliverable, event.now), updatedAt: event.now } };
  }
  if (event.type === 'withdraw') {
    if (deliverable.status !== 'awaiting_client') return { ok: false, reason: 'not_awaiting' };
    // The client never saw it, so the round and the wait are both taken back.
    const { awaitingSince: _unsent, ...rest } = deliverable;
    return { ok: true, scopeChange: false, deliverable: { ...rest, status: deliverable.changeRounds > 0 ? 'changes_requested' : 'draft', round: deliverable.round - 1, updatedAt: event.now } };
  }
  if (event.type === 'request') {
    if (deliverable.status === 'awaiting_client') return { ok: false, reason: 'already_awaiting' };
    return { ok: true, scopeChange: false, deliverable: { ...deliverable, status: 'awaiting_client', round: deliverable.round + 1, awaitingSince: event.now, updatedAt: event.now } };
  }
  if (deliverable.status !== 'awaiting_client') return { ok: false, reason: 'not_awaiting' };
  if (event.answer.kind === 'none') return { ok: false, reason: 'no_answer' };
  const { awaitingSince: _paused, ...rest } = deliverable;
  const base = { ...rest, clientWaitMs: waited(deliverable, event.now), updatedAt: event.now };
  if (event.answer.kind === 'approve') return { ok: true, scopeChange: false, deliverable: { ...base, status: 'approved' } };
  const changeRounds = deliverable.changeRounds + 1;
  return { ok: true, scopeChange: changeRounds > deliverable.includedRounds, deliverable: { ...base, status: 'changes_requested', changeRounds } };
}

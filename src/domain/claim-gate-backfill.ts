/**
 * Historical claim-gate backfill (#320 remainder): sent replies from before claim-gate
 * verdicts were stored beside messages carry no gate record, while the drafts of those
 * turns still hold one (`drafts.claim_gate`, #612). This job joins a historical trace to
 * a sent message only where the pairing is provable, and writes it into
 * `claim_gate_traces` so the existing read path renders the verdict beside the reply.
 *
 * Pairing discipline (the `attachClaimGateTraces` order, hardened for a write):
 * 1. exact `replyToId` — the sent reply names the inbound its turn answered;
 * 2. exact sent-text match — the sent text is the draft text the gate evaluated;
 * 3. order-based — the trace claims the first unclaimed outbound after its inbound,
 *    but only when a single turn is pending at that moment.
 * Anything else is ambiguous and is left unpaired and counted, never guessed: two
 * different traces for one turn, several replies to one inbound that the draft text
 * cannot tell apart, several pending turns competing for one reply, or a draft copy
 * that disagrees with a live-persisted trace (the live record is never overwritten).
 *
 * Safety policy (mirrors the #414 contact backfill):
 * - Dry-run by default; applying is an explicit operator action.
 * - Only drafts that actually sent (`sent`/`approved`) are sources. A rejected,
 *   expired, or still-pending draft's verdict never attaches to a reply it did not
 *   produce; those drafts are counted as ineligible.
 * - Bounded and resumable: chats are processed in sorted batches behind a cursor
 *   (the last processed chat id); `done` is true when a batch reaches the end.
 * - Idempotent: a trace already stored for a turn counts as already present and is
 *   not rewritten, so a re-run after completion writes nothing.
 * - Every run (dry or applied) appends a counts-only record to the audit ledger.
 */

import type { MemoryStore } from './memory-store';
import type { AgentDraft, ChatMessage, ClaimBackfillRunRecord, ClaimGateTrace } from './types';

export interface ClaimBackfillCandidate {
  draftId: string;
  chatId: string;
  inboundMessageId: string;
  trace: ClaimGateTrace;
  proposedReply: string;
  status: AgentDraft['status'];
  createdAt: number;
}

export type ClaimPairingProof = 'reply_to' | 'reply_to_text' | 'text_match' | 'order';

export interface ClaimPairing {
  inboundMessageId: string;
  messageId: string;
  proof: ClaimPairingProof;
  trace: ClaimGateTrace;
  createdAt: number;
}

export type ClaimAmbiguousReason =
  | 'multiple_traces_for_turn'
  | 'multiple_replies_to_turn'
  | 'multiple_pending_turns'
  | 'multiple_text_matches'
  | 'text_claimed_by_multiple_turns'
  | 'conflicts_with_existing_trace';

export type ClaimUnpairedReason = 'no_sent_reply' | 'inbound_not_in_history';

export interface ClaimPairingResult {
  paired: ClaimPairing[];
  alreadyPresent: string[];
  ambiguous: Array<{ inboundMessageId: string; reason: ClaimAmbiguousReason }>;
  unpaired: Array<{ inboundMessageId: string; reason: ClaimUnpairedReason }>;
}

export interface ClaimBackfillCounts {
  chatsScanned: number;
  candidates: number;
  paired: number;
  written: number;
  alreadyPresent: number;
  ambiguous: number;
  unpaired: number;
  ineligible: number;
}

export interface ClaimBackfillReport {
  dryRun: boolean;
  actor: string;
  batchSize: number;
  cursor?: string;
  nextCursor?: string;
  done: boolean;
  counts: ClaimBackfillCounts;
  pairings: Array<{ chatId: string } & ClaimPairing>;
  ambiguous: Array<{ chatId: string; inboundMessageId: string; reason: ClaimAmbiguousReason }>;
  unpaired: Array<{ chatId: string; inboundMessageId: string; reason: ClaimUnpairedReason }>;
  /** True when a detail list hit its cap; the counts stay authoritative. */
  detailTruncated: boolean;
  runId: string;
}

const DETAIL_CAP = 200;
const ELIGIBLE_STATUSES: ReadonlySet<AgentDraft['status']> = new Set(['sent', 'approved']);

function traceKey(trace: ClaimGateTrace): string {
  return JSON.stringify(trace);
}

function normalizedText(text: string): string {
  return text.trim();
}

interface TurnGroup {
  inboundMessageId: string;
  trace: ClaimGateTrace;
  proposedReplies: string[];
  createdAt: number;
}

/**
 * Pair historical traces to sent messages for one chat. `messages` is the chat's
 * loaded history in chronological order; `existing` is the live trace map already
 * stored for the chat. Pure: writes nothing.
 */
export function pairHistoricalClaimTraces(
  messages: readonly ChatMessage[],
  candidates: readonly ClaimBackfillCandidate[],
  existing: ReadonlyMap<string, ClaimGateTrace>,
): ClaimPairingResult {
  const result: ClaimPairingResult = { paired: [], alreadyPresent: [], ambiguous: [], unpaired: [] };
  const byId = new Map(messages.map((message) => [message.id, message]));
  const position = new Map(messages.map((message, index) => [message.id, index]));

  // Group re-drafts of one turn; identical traces deduplicate, different ones refuse.
  const groups = new Map<string, TurnGroup>();
  const refused = new Set<string>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.inboundMessageId);
    if (!group) {
      groups.set(candidate.inboundMessageId, {
        inboundMessageId: candidate.inboundMessageId,
        trace: candidate.trace,
        proposedReplies: [candidate.proposedReply],
        createdAt: candidate.createdAt,
      });
      continue;
    }
    if (traceKey(group.trace) !== traceKey(candidate.trace)) {
      refused.add(candidate.inboundMessageId);
      continue;
    }
    group.proposedReplies.push(candidate.proposedReply);
    group.createdAt = Math.max(group.createdAt, candidate.createdAt);
  }

  const pending = new Map<string, TurnGroup>();
  for (const group of groups.values()) {
    if (refused.has(group.inboundMessageId)) {
      result.ambiguous.push({ inboundMessageId: group.inboundMessageId, reason: 'multiple_traces_for_turn' });
      continue;
    }
    const live = existing.get(group.inboundMessageId);
    if (live) {
      if (traceKey(live) === traceKey(group.trace)) result.alreadyPresent.push(group.inboundMessageId);
      else result.ambiguous.push({ inboundMessageId: group.inboundMessageId, reason: 'conflicts_with_existing_trace' });
      continue;
    }
    if (!byId.has(group.inboundMessageId)) {
      result.unpaired.push({ inboundMessageId: group.inboundMessageId, reason: 'inbound_not_in_history' });
      continue;
    }
    pending.set(group.inboundMessageId, group);
  }

  const claimedOutbound = new Set<string>();
  const pair = (group: TurnGroup, messageId: string, proof: ClaimPairingProof) => {
    result.paired.push({ inboundMessageId: group.inboundMessageId, messageId, proof, trace: group.trace, createdAt: group.createdAt });
    claimedOutbound.add(messageId);
    pending.delete(group.inboundMessageId);
  };
  const refuse = (group: TurnGroup, reason: ClaimAmbiguousReason) => {
    result.ambiguous.push({ inboundMessageId: group.inboundMessageId, reason });
    pending.delete(group.inboundMessageId);
  };

  // 1. Exact replyToId: the sent reply names the inbound its turn answered.
  // (pair/refuse delete the current group from `pending`; Map iteration tolerates that.)
  for (const group of pending.values()) {
    const replies = messages.filter((m) => m.isFromMe && m.replyToId === group.inboundMessageId && !claimedOutbound.has(m.id));
    const [onlyReply] = replies;
    if (!onlyReply) continue;
    if (replies.length === 1) {
      pair(group, onlyReply.id, 'reply_to');
      continue;
    }
    const texts = new Set(group.proposedReplies.map(normalizedText));
    const matching = replies.filter((m) => texts.has(normalizedText(m.text)));
    const [onlyMatch] = matching;
    if (matching.length === 1 && onlyMatch) pair(group, onlyMatch.id, 'reply_to_text');
    else refuse(group, 'multiple_replies_to_turn');
  }

  // 2. Exact sent-text match: the sent text is the draft text the gate evaluated.
  const textClaims = new Map<string, TurnGroup[]>();
  for (const group of pending.values()) {
    const inboundAt = position.get(group.inboundMessageId) ?? -1;
    const texts = new Set(group.proposedReplies.map(normalizedText));
    const matches = messages.filter((m, index) => m.isFromMe && !claimedOutbound.has(m.id)
      && index > inboundAt && texts.has(normalizedText(m.text)));
    if (matches.length > 1) {
      refuse(group, 'multiple_text_matches');
      continue;
    }
    const [onlyMatch] = matches;
    if (onlyMatch) {
      const claimants = textClaims.get(onlyMatch.id) ?? [];
      claimants.push(group);
      textClaims.set(onlyMatch.id, claimants);
    }
  }
  for (const [messageId, claimants] of textClaims) {
    const [onlyClaimant] = claimants;
    if (claimants.length === 1 && onlyClaimant) pair(onlyClaimant, messageId, 'text_match');
    else for (const group of claimants) refuse(group, 'text_claimed_by_multiple_turns');
  }

  // 3. Order-based, single pending turn only (the attach discipline, hardened):
  // several pending turns competing for one reply is a guess, so all of them refuse.
  const waiting: TurnGroup[] = [];
  for (const message of messages) {
    if (!message.isFromMe) {
      const group = pending.get(message.id);
      if (group) waiting.push(group);
      continue;
    }
    if (claimedOutbound.has(message.id) || waiting.length === 0) continue;
    const [onlyWaiting] = waiting;
    if (waiting.length === 1 && onlyWaiting) {
      pair(onlyWaiting, message.id, 'order');
      waiting.length = 0;
    } else {
      for (const group of waiting) refuse(group, 'multiple_pending_turns');
      waiting.length = 0;
    }
  }

  for (const group of pending.values()) {
    result.unpaired.push({ inboundMessageId: group.inboundMessageId, reason: 'no_sent_reply' });
  }
  return result;
}

function toCandidate(draft: AgentDraft): ClaimBackfillCandidate | undefined {
  if (!draft.claimGate) return undefined;
  return {
    draftId: draft.id,
    chatId: draft.chatId,
    inboundMessageId: draft.incomingMessageId,
    trace: draft.claimGate,
    proposedReply: draft.proposedReply,
    status: draft.status,
    createdAt: draft.createdAt,
  };
}

export interface ClaimBackfillInput {
  dryRun?: boolean;
  batchSize?: number;
  cursor?: string;
  actor?: string;
  /** Messages loaded per chat for pairing; the loaded window bounds what can pair. */
  messageLimit?: number;
  /** Internal: the status scan reads through the job without entering the audit ledger. */
  recordRun?: boolean;
}

/**
 * Run one backfill batch over the chats that still hold historical draft traces.
 * Writes the provable pairings when `dryRun` is false; always appends the run to
 * the audit ledger. Resume by passing the returned `nextCursor` back in.
 */
export function runClaimGateBackfill(store: MemoryStore, input: ClaimBackfillInput = {}): ClaimBackfillReport {
  const startedAt = Date.now();
  const dryRun = input.dryRun ?? true;
  const actor = input.actor?.trim() || 'backfill';
  const batchSize = Math.min(Math.max(1, Math.trunc(input.batchSize ?? 50)), 500);
  const messageLimit = Math.min(Math.max(50, Math.trunc(input.messageLimit ?? 5000)), 20000);

  const drafts = store.listClaimGateDrafts();
  const draftsByChat = new Map<string, AgentDraft[]>();
  for (const draft of drafts) {
    const list = draftsByChat.get(draft.chatId) ?? [];
    list.push(draft);
    draftsByChat.set(draft.chatId, list);
  }
  const chatIds = [...draftsByChat.keys()].toSorted((a, b) => a.localeCompare(b));
  const cursor = input.cursor;
  const pendingChats = cursor ? chatIds.filter((chatId) => chatId > cursor) : chatIds;
  const batch = pendingChats.slice(0, batchSize);
  const done = pendingChats.length <= batchSize;
  const nextCursor = done ? undefined : batch[batch.length - 1];

  const counts: ClaimBackfillCounts = {
    chatsScanned: 0, candidates: 0, paired: 0, written: 0,
    alreadyPresent: 0, ambiguous: 0, unpaired: 0, ineligible: 0,
  };
  const pairings: ClaimBackfillReport['pairings'] = [];
  const ambiguous: ClaimBackfillReport['ambiguous'] = [];
  const unpaired: ClaimBackfillReport['unpaired'] = [];
  let detailTruncated = false;
  const pushDetail = <T>(list: T[], entry: T) => {
    if (list.length < DETAIL_CAP) list.push(entry);
    else detailTruncated = true;
  };

  for (const chatId of batch) {
    counts.chatsScanned += 1;
    const chatDrafts = draftsByChat.get(chatId) ?? [];
    const candidates: ClaimBackfillCandidate[] = [];
    for (const draft of chatDrafts) {
      const candidate = toCandidate(draft);
      if (!candidate) continue;
      if (!ELIGIBLE_STATUSES.has(candidate.status)) {
        counts.ineligible += 1;
        continue;
      }
      candidates.push(candidate);
    }
    counts.candidates += candidates.length;
    if (candidates.length === 0) continue;
    const messages = store.getMessages(chatId, messageLimit);
    const existing = store.getClaimGateTraces(chatId, 1000);
    const pairing = pairHistoricalClaimTraces(messages, candidates, existing);
    counts.paired += pairing.paired.length;
    counts.alreadyPresent += pairing.alreadyPresent.length;
    counts.ambiguous += pairing.ambiguous.length;
    counts.unpaired += pairing.unpaired.length;
    for (const entry of pairing.paired) {
      pushDetail(pairings, { chatId, ...entry });
      if (!dryRun) {
        store.saveClaimGateTrace({
          chatId, inboundMessageId: entry.inboundMessageId, trace: entry.trace, createdAt: entry.createdAt,
        });
        counts.written += 1;
      }
    }
    for (const entry of pairing.ambiguous) pushDetail(ambiguous, { chatId, ...entry });
    for (const entry of pairing.unpaired) pushDetail(unpaired, { chatId, ...entry });
  }

  const run: ClaimBackfillRunRecord = {
    id: crypto.randomUUID(),
    actor,
    dryRun,
    startedAt,
    finishedAt: Date.now(),
    batchSize,
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    done,
    counts: { ...counts },
  };
  if (input.recordRun !== false) store.recordClaimBackfillRun(run);

  return {
    dryRun, actor, batchSize,
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    done, counts, pairings, ambiguous, unpaired, detailTruncated,
    runId: run.id,
  };
}

export interface ClaimBackfillStatus {
  lastRun?: ClaimBackfillRunRecord;
  recentRuns: ClaimBackfillRunRecord[];
  /** What a full dry-run scan finds right now, aggregated over every chat. */
  pending: { counts: ClaimBackfillCounts; ambiguous: ClaimBackfillReport['ambiguous']; unpaired: ClaimBackfillReport['unpaired']; detailTruncated: boolean };
}

/** The audit/progress surface: the run ledger plus a live pending scan. Writes no traces. */
export function claimBackfillStatus(store: MemoryStore): ClaimBackfillStatus {
  const counts: ClaimBackfillCounts = {
    chatsScanned: 0, candidates: 0, paired: 0, written: 0,
    alreadyPresent: 0, ambiguous: 0, unpaired: 0, ineligible: 0,
  };
  const ambiguous: ClaimBackfillReport['ambiguous'] = [];
  const unpaired: ClaimBackfillReport['unpaired'] = [];
  let detailTruncated = false;
  let cursor: string | undefined;
  for (let guard = 0; guard < 10000; guard += 1) {
    const report = runClaimGateBackfill(store, { dryRun: true, batchSize: 500, cursor, actor: 'status-scan', recordRun: false });
    counts.chatsScanned += report.counts.chatsScanned;
    counts.candidates += report.counts.candidates;
    counts.paired += report.counts.paired;
    counts.written += report.counts.written;
    counts.alreadyPresent += report.counts.alreadyPresent;
    counts.ambiguous += report.counts.ambiguous;
    counts.unpaired += report.counts.unpaired;
    counts.ineligible += report.counts.ineligible;
    for (const entry of report.ambiguous) {
      if (ambiguous.length < DETAIL_CAP) ambiguous.push(entry);
      else detailTruncated = true;
    }
    for (const entry of report.unpaired) {
      if (unpaired.length < DETAIL_CAP) unpaired.push(entry);
      else detailTruncated = true;
    }
    if (report.detailTruncated) detailTruncated = true;
    if (report.done) break;
    cursor = report.nextCursor;
  }
  const recentRuns = store.listClaimBackfillRuns(20);
  return { lastRun: recentRuns[0], recentRuns, pending: { counts, ambiguous, unpaired, detailTruncated } };
}

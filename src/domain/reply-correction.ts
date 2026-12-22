/**
 * #624: applies the reply-correction policy after a live customer edit or
 * delete. Composes the send ledger (which replies went out), the #625
 * dossier outcome (which commitments rested on the message) and the draft
 * store (the owner-facing correction). It never sends.
 */

import type { AgentDraft } from './types';
import {
  buildReplyCorrectionDraft, decideReplyCorrection, isReplyCorrectionDraftFor, replyCorrectionDraftId, replyCorrectionLocale,
  type DeliveredReplyRef, type ReplyCorrectionDecision,
} from './reply-correction-policy';

export const REPLY_CORRECTION_DRAFT_TTL_MS = 24 * 60 * 60_000;

export interface ReplyCorrectionCommitmentRef {
  kind: 'fact' | 'commitment';
  record: { id: string; sourceMessageIds: readonly string[] };
}

export interface ReplyCorrectionDeps {
  intentsForAnsweredMessage(chatId: string, messageId: string): readonly DeliveredReplyRef[];
  pendingDrafts(chatId: string): readonly AgentDraft[];
  getDraft(id: string): AgentDraft | undefined;
  expireDraft(id: string): void;
  saveDraft(draft: AgentDraft): void;
  language(): string | undefined;
  now(): number;
}

export interface ReplyCorrectionEvent {
  chatId: string;
  messageId: string;
  kind: 'edit' | 'delete';
  /** The corrected message was sent by the account itself (owner edit). */
  fromMe: boolean;
  correctedText?: string;
  editCount?: number;
  /** Dossier records #625 staled or retracted for this correction. */
  dossierRecords: readonly ReplyCorrectionCommitmentRef[];
}

export interface ReplyCorrectionResult {
  decision: ReplyCorrectionDecision;
  draftId?: string;
  expiredDraftIds: string[];
}

export function applyReplyCorrection(deps: ReplyCorrectionDeps, event: ReplyCorrectionEvent): ReplyCorrectionResult {
  if (event.fromMe) return { decision: { action: 'none', reason: 'no_delivered_reply' }, expiredDraftIds: [] };
  const commitmentIds = [...new Set(event.dossierRecords
    .filter((entry) => entry.kind === 'commitment' && entry.record.sourceMessageIds.includes(event.messageId))
    .map((entry) => entry.record.id))];
  const decision = decideReplyCorrection({
    kind: event.kind,
    answeredMessageId: event.messageId,
    replies: deps.intentsForAnsweredMessage(event.chatId, event.messageId),
    commitmentIds,
  });
  const version = event.kind === 'delete' ? 'deleted' as const : (event.editCount ?? 1);
  const currentId = replyCorrectionDraftId(event.messageId, version);
  // A replayed event for a version already handled changes nothing: the
  // owner's approve/reject on that draft stands.
  if (deps.getDraft(currentId)) return { decision, draftId: currentId, expiredDraftIds: [] };
  // A newer correction of the same message replaces any older pending
  // correction draft, so an edit storm leaves one draft, never a pile.
  const expiredDraftIds: string[] = [];
  for (const draft of deps.pendingDrafts(event.chatId)) {
    if (!isReplyCorrectionDraftFor(draft.id, event.messageId)) continue;
    deps.expireDraft(draft.id);
    expiredDraftIds.push(draft.id);
  }
  if (decision.action !== 'draft_correction' || !decision.quoteMessageId) {
    return { decision, expiredDraftIds };
  }
  const now = deps.now();
  const draft = buildReplyCorrectionDraft({
    chatId: event.chatId,
    kind: event.kind,
    answeredMessageId: event.messageId,
    version,
    quoteMessageId: decision.quoteMessageId,
    correctedText: event.kind === 'edit' ? event.correctedText : undefined,
    locale: replyCorrectionLocale(deps.language()),
    now,
    ttlMs: REPLY_CORRECTION_DRAFT_TTL_MS,
  });
  deps.saveDraft(draft);
  return { decision, draftId: draft.id, expiredDraftIds };
}

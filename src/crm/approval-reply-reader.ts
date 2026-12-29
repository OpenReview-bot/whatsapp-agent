import { readClientAnswer, readSatisfaction, type Deliverable } from '../domain/approval-rounds';
import type { ApprovalRoundsStore } from '../domain/approval-rounds-store';
import type { AgentDraft } from '../domain/types';
import type { SalesDialect } from '../sales/types';
import { approvalDraftId, satisfactionDraftId, type ApprovalDrafts } from './approval-rounds-routes';

/**
 * #931 part 3: reads a client's reply against the request they were sent. A reply counts only when
 * exactly one request waits in the chat and its draft was actually approved for sending, so a request
 * the owner dropped can't be answered. The owner hears each answer as a notice; past the included
 * rounds a scope-change note waits as a draft for the owner, never sent on its own. A 0 to 10 reply
 * is kept as the satisfaction score only after the owner's question went out.
 */
export interface ApprovalReplyNotices {
  raise(input: { key: string; kind: string; severity?: 'info' | 'warning' | 'critical'; title: string; body?: string; now?: number }): unknown;
}

export interface ApprovalReplyReaderDeps {
  rounds: ApprovalRoundsStore;
  drafts: ApprovalDrafts;
  notices?: ApprovalReplyNotices;
  brandId: string;
  dialect?: (brandId: string) => SalesDialect;
}

const wentOut = (draft: AgentDraft | undefined): boolean => draft?.status === 'approved' || draft?.status === 'sent';

export function scopeChangeText(title: string, includedRounds: number, dialect: SalesDialect): string {
  if (dialect === 'en') return `Thanks for the notes on "${title}". The agreement covered ${includedRounds} rounds of changes, so I'll send you what this extra round adds before we start on it.`;
  return `شكرًا على ملاحظاتك على "${title}". الاتفاق كان شامل ${includedRounds} جولات تعديل، فهبعتلك تكلفة الجولة الزيادة دي قبل ما نبدأ فيها.`;
}

export function createApprovalReplyReader(deps: ApprovalReplyReaderDeps) {
  const { rounds, drafts, brandId } = deps;

  const draftScopeChange = (deliverable: Deliverable, now: number): void => {
    drafts.saveDraft({
      id: `draft_scope_${deliverable.id}_${deliverable.changeRounds}`,
      chatId: deliverable.chatId,
      incomingMessageId: `scope_${deliverable.id}_${deliverable.changeRounds}`,
      incomingText: '[Change request past the agreement]',
      proposedReply: scopeChangeText(deliverable.title, deliverable.includedRounds, deps.dialect?.(brandId) ?? 'ar-EG'),
      reasoning: `The client asked for change round ${deliverable.changeRounds} on "${deliverable.title}"; the agreement covers ${deliverable.includedRounds}.`,
      confidence: 1,
      createdAt: now,
      status: 'pending',
      intent: 'crm_scope_change',
      gate: { action: 'draft', reason: 'scope_change', features: { deterministic: true } },
    });
  };

  const readAnswer = (open: Deliverable, text: string, now: number): boolean => {
    if (!wentOut(drafts.getDraft(approvalDraftId(open)))) return false;
    const answer = readClientAnswer(text);
    if (answer.kind === 'none') return false;
    const outcome = rounds.apply(brandId, open.id, { type: 'answer', answer, now });
    if (!outcome?.ok) return false;
    const key = `approval_round:${open.id}:${open.round}`;
    if (answer.kind === 'approve') {
      deps.notices?.raise({ key, kind: 'approval_round', title: `Client approved "${open.title}"`, body: `Approved in round ${open.round}.`, now });
      return true;
    }
    deps.notices?.raise({ key, kind: 'approval_round', title: `Client asked for changes on "${open.title}"`, body: answer.note, now });
    if (outcome.scopeChange) {
      draftScopeChange(outcome.deliverable, now);
      deps.notices?.raise({
        key: `${key}:scope`, kind: 'approval_round', severity: 'warning', now,
        title: `"${open.title}" is past the agreed change rounds`,
        body: `This is change round ${outcome.deliverable.changeRounds} of ${open.includedRounds} included. A note about the extra round waits in the chat as a draft.`,
      });
    }
    return true;
  };

  const readScore = (chatId: string, text: string, now: number): boolean => {
    const asked = rounds.unratedForChat(brandId, chatId).filter((deliverable) => wentOut(drafts.getDraft(satisfactionDraftId(deliverable))));
    const [only] = asked;
    if (asked.length !== 1 || !only) return false;
    const score = readSatisfaction(text);
    if (score === undefined) return false;
    const outcome = rounds.apply(brandId, only.id, { type: 'satisfaction', score, now });
    if (!outcome?.ok) return false;
    deps.notices?.raise({ key: `approval_satisfaction:${only.id}`, kind: 'approval_round', title: `Client rated "${only.title}" ${score} out of 10`, now });
    return true;
  };

  return {
    /** Reads one inbound customer message; returns whether it answered a request. */
    onInbound(input: { chatId: string; text: string; now: number }): boolean {
      const text = input.text.trim();
      if (!text) return false;
      const open = rounds.awaitingForChat(brandId, input.chatId);
      if (open) return readAnswer(open, text, input.now);
      return readScore(input.chatId, text, input.now);
    },
  };
}

import { afterEach, describe, expect, it } from 'bun:test';
import { createApprovalReplyReader } from '../src/crm/approval-reply-reader';
import { approvalDraftId, satisfactionDraftId } from '../src/crm/approval-rounds-routes';
import { ApprovalRoundsStore } from '../src/domain/approval-rounds-store';
import type { AgentDraft } from '../src/domain/types';

const CHAT = '201000000931@s.whatsapp.net';
const stores: ApprovalRoundsStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const draftStub = (id: string, status: AgentDraft['status']): AgentDraft => ({
  id, chatId: CHAT, incomingMessageId: id, incomingText: '', proposedReply: '', reasoning: '', confidence: 1, createdAt: 0, status,
});

function setup() {
  const rounds = new ApprovalRoundsStore({ dbPath: ':memory:' });
  stores.push(rounds);
  const drafts = new Map<string, AgentDraft>();
  const notices: Array<{ key: string; title: string; severity?: string; body?: string }> = [];
  const reader = createApprovalReplyReader({
    rounds, brandId: 'default', dialect: () => 'en',
    drafts: {
      saveDraft: (draft) => { drafts.set(draft.id, draft); },
      getDraft: (id) => drafts.get(id),
      updateDraftStatus: (id, status) => { const draft = drafts.get(id); if (draft) draft.status = status; return draft; },
    },
    notices: { raise: (notice) => { notices.push(notice); return undefined; } },
  });
  const requested = (title: string, includedRounds: number, draftStatus: AgentDraft['status'] = 'sent') => {
    const { id } = rounds.create('default', { chatId: CHAT, title, includedRounds });
    const outcome = rounds.apply('default', id, { type: 'request', now: 10 });
    if (!outcome?.ok) throw new Error('request failed');
    drafts.set(approvalDraftId(outcome.deliverable), draftStub(approvalDraftId(outcome.deliverable), draftStatus));
    return id;
  };
  return { rounds, drafts, notices, reader, requested };
}

describe('approval reply reader (#931)', () => {
  it('records an approval and tells the owner', () => {
    const { rounds, notices, reader, requested } = setup();
    const id = requested('Logo', 1);
    expect(reader.onInbound({ chatId: CHAT, text: 'موافق', now: 20 })).toBe(true);
    expect(rounds.get('default', id)).toMatchObject({ status: 'approved', clientWaitMs: 10 });
    expect(notices).toEqual([expect.objectContaining({ title: 'Client approved "Logo"' })]);
  });

  it('keeps the change note, and past the included rounds drafts a scope note for the owner and warns', () => {
    const { rounds, drafts, notices, reader, requested } = setup();
    const id = requested('Menu', 0);
    expect(reader.onInbound({ chatId: CHAT, text: 'تعديل: كبّر الأسعار', now: 30 })).toBe(true);
    expect(rounds.changesFor('default', id)).toEqual([{ changeRound: 1, note: 'تعديل: كبّر الأسعار', at: 30 }]);
    expect(notices.map((notice) => notice.severity ?? 'info')).toEqual(['info', 'warning']);
    const scope = drafts.get(`draft_scope_${id}_1`);
    expect(scope).toMatchObject({ status: 'pending', chatId: CHAT, intent: 'crm_scope_change' });
    expect(scope?.proposedReply).toContain('0 rounds');
    expect([...drafts.values()].filter((draft) => draft.status === 'sent')).toHaveLength(1);
  });

  it('ignores a reply when the request never went out, when it is not an answer, or when two requests wait', () => {
    const one = setup();
    one.requested('Logo', 1, 'pending');
    expect(one.reader.onInbound({ chatId: CHAT, text: 'approved', now: 20 })).toBe(false);
    const two = setup();
    two.requested('Logo', 1);
    expect(two.reader.onInbound({ chatId: CHAT, text: 'شكرا هشوفه', now: 20 })).toBe(false);
    two.requested('Menu', 1);
    expect(two.reader.onInbound({ chatId: CHAT, text: 'approved', now: 20 })).toBe(false);
    expect(two.notices).toEqual([]);
  });

  it('keeps a 0 to 10 score only after the question went out, once', () => {
    const { rounds, drafts, notices, reader, requested } = setup();
    const id = requested('Logo', 1);
    reader.onInbound({ chatId: CHAT, text: 'approved', now: 20 });
    expect(reader.onInbound({ chatId: CHAT, text: '9', now: 30 })).toBe(false);
    const deliverable = rounds.get('default', id);
    if (!deliverable) throw new Error('missing');
    drafts.set(satisfactionDraftId(deliverable), draftStub(satisfactionDraftId(deliverable), 'sent'));
    expect(reader.onInbound({ chatId: CHAT, text: '٩ من 10', now: 40 })).toBe(true);
    expect(rounds.get('default', id)?.satisfaction).toBe(9);
    expect(reader.onInbound({ chatId: CHAT, text: '3', now: 50 })).toBe(false);
    expect(notices.at(-1)?.title).toBe('Client rated "Logo" 9 out of 10');
  });
});

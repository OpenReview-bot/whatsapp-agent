import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { applyReplyCorrection, type ReplyCorrectionDeps } from '../src/domain/reply-correction';
import {
  DELETED_MESSAGE_PLACEHOLDER, decideReplyCorrection, replyCorrectionDraftId, replyCorrectionLocale,
  replyCorrectionText, type DeliveredReplyRef,
} from '../src/domain/reply-correction-policy';
import { EVENT_CATALOG, mapReplyCorrectionFlagged } from '../src/domain/event-catalog';
import type { AgentDraft, ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

// #624 (option D, step 1): a reply that already went out is never unsent or
// auto-corrected. Informational replies are flagged; a reply resting on a
// commitment gets an owner-facing correction draft that quotes our reply.

const CHAT = '201000000002@s.whatsapp.net';
const T0 = 1_700_000_000_000;

const reply = (over: Partial<DeliveredReplyRef> = {}): DeliveredReplyRef => ({
  intentId: 'intent-1', sourceKind: 'autopilot', state: 'delivered', nativeMessageId: 'wamid.reply-1', createdAt: T0, ...over,
});

function fakeDeps(replies: DeliveredReplyRef[], drafts: AgentDraft[] = []) {
  const store = new Map(drafts.map((draft) => [draft.id, draft]));
  const expired: string[] = [];
  const deps: ReplyCorrectionDeps = {
    intentsForAnsweredMessage: () => replies,
    pendingDrafts: () => [...store.values()].filter((draft) => draft.status === 'pending'),
    getDraft: (id) => store.get(id),
    expireDraft: (id) => {
      const draft = store.get(id);
      if (draft) store.set(id, { ...draft, status: 'expired' });
      expired.push(id);
    },
    saveDraft: (draft) => { store.set(draft.id, draft); },
    language: () => 'ar-EG',
    now: () => T0 + 5_000,
  };
  return { deps, store, expired };
}

const commitment = (id: string, sources: string[]) => ({ kind: 'commitment' as const, record: { id, sourceMessageIds: sources } });
const fact = (id: string, sources: string[]) => ({ kind: 'fact' as const, record: { id, sourceMessageIds: sources } });

describe('reply correction policy (#624)', () => {
  it('does nothing when no agent reply to the message was delivered', () => {
    expect(decideReplyCorrection({ kind: 'edit', answeredMessageId: 'm-1', replies: [], commitmentIds: [] }))
      .toEqual({ action: 'none', reason: 'no_delivered_reply' });
    // Owner-typed, queued, failed or superseded replies never count.
    const notDelivered = [
      reply({ sourceKind: 'ui' }), reply({ state: 'queued' }), reply({ state: 'failed' }), reply({ state: 'superseded' }),
    ];
    expect(decideReplyCorrection({ kind: 'delete', answeredMessageId: 'm-1', replies: notDelivered, commitmentIds: ['c-1'] }).action)
      .toBe('none');
  });

  it('flags an informational reply and drafts only when a commitment rested on the message', () => {
    expect(decideReplyCorrection({ kind: 'edit', answeredMessageId: 'm-1', replies: [reply()], commitmentIds: [] }))
      .toEqual({ action: 'flag', reason: 'informational', replyIntentIds: ['intent-1'] });
    const drafted = decideReplyCorrection({
      kind: 'edit', answeredMessageId: 'm-1', commitmentIds: ['c-1'],
      replies: [reply(), reply({ intentId: 'intent-2', nativeMessageId: 'wamid.reply-2', createdAt: T0 + 10 })],
    });
    expect(drafted).toEqual({
      action: 'draft_correction', reason: 'commitment_affected',
      replyIntentIds: ['intent-1', 'intent-2'], commitmentIds: ['c-1'], quoteMessageId: 'wamid.reply-2',
    });
  });

  it('uses fixed wording that never restates a value', () => {
    expect(replyCorrectionLocale('en-US')).toBe('en');
    expect(replyCorrectionLocale('ar-EG')).toBe('ar');
    expect(replyCorrectionLocale(undefined)).toBe('ar');
    expect(replyCorrectionText('delete', 'ar')).toContain('حذف');
    expect(replyCorrectionText('edit', 'en')).toContain('correction');
  });
});

const editEvent = (editCount: number) => ({
  chatId: CHAT, messageId: 'm-1', kind: 'edit' as const, fromMe: false, correctedText: `v${editCount}`, editCount,
  dossierRecords: [commitment('c-1', ['m-1'])],
});

describe('applyReplyCorrection (#624)', () => {
  it('flags without drafting when the corrected message backed only facts', () => {
    const { deps, store } = fakeDeps([reply()]);
    const result = applyReplyCorrection(deps, {
      chatId: CHAT, messageId: 'm-1', kind: 'edit', fromMe: false, correctedText: 'new', editCount: 1,
      dossierRecords: [fact('f-1', ['m-1'])],
    });
    expect(result.decision.action).toBe('flag');
    expect(result.draftId).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('ignores commitments that did not cite the corrected message', () => {
    const { deps } = fakeDeps([reply()]);
    const result = applyReplyCorrection(deps, {
      chatId: CHAT, messageId: 'm-1', kind: 'edit', fromMe: false, correctedText: 'new', editCount: 1,
      dossierRecords: [commitment('c-other', ['m-9'])],
    });
    expect(result.decision.action).toBe('flag');
  });

  it('drafts a correction quoting our reply; a delete never carries the deleted text', () => {
    const { deps, store } = fakeDeps([reply()]);
    const result = applyReplyCorrection(deps, {
      chatId: CHAT, messageId: 'm-1', kind: 'delete', fromMe: false,
      dossierRecords: [commitment('c-1', ['m-1'])],
    });
    expect(result.draftId).toBe(replyCorrectionDraftId('m-1', 'deleted'));
    const draft = store.get(result.draftId ?? '');
    expect(draft?.status).toBe('pending');
    expect(draft?.incomingMessageId).toBe('wamid.reply-1');
    expect(draft?.incomingText).toBe(DELETED_MESSAGE_PLACEHOLDER);
    expect(draft?.proposedReply).toBe(replyCorrectionText('delete', 'ar'));
    expect(draft?.intent).toBe('reply_correction');
  });

  it('keeps one pending draft through an edit storm and never resurrects a handled one', () => {
    const { deps, store, expired } = fakeDeps([reply()]);
    applyReplyCorrection(deps, editEvent(1));
    applyReplyCorrection(deps, editEvent(2));
    expect(expired).toEqual([replyCorrectionDraftId('m-1', 1)]);
    const pending = [...store.values()].filter((draft) => draft.status === 'pending').map((draft) => draft.id);
    expect(pending).toEqual([replyCorrectionDraftId('m-1', 2)]);
    // The owner rejects; a replay of the same edit leaves the rejection alone.
    const current = store.get(replyCorrectionDraftId('m-1', 2));
    if (current) store.set(current.id, { ...current, status: 'rejected' });
    const replay = applyReplyCorrection(deps, editEvent(2));
    expect(replay.expiredDraftIds).toEqual([]);
    expect(store.get(replyCorrectionDraftId('m-1', 2))?.status).toBe('rejected');
  });

  it('skips the owner editing their own message', () => {
    const { deps, store } = fakeDeps([reply()]);
    const result = applyReplyCorrection(deps, {
      chatId: CHAT, messageId: 'm-1', kind: 'edit', fromMe: true, editCount: 1,
      dossierRecords: [commitment('c-1', ['m-1'])],
    });
    expect(result.decision.action).toBe('none');
    expect(store.size).toBe(0);
  });
});

describe('ledger and store wiring (#624)', () => {
  it('finds delivered replies by answered message and the draft approves as a quote of our reply', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('reply-correction-1') });
    const inbound: ChatMessage = {
      id: 'm-1', chatId: CHAT, sender: CHAT, senderName: 'Customer', text: 'book me at 5',
      timestamp: T0, isFromMe: false, type: 'text', status: 'delivered',
    };
    memory.addMessage(inbound);
    const ledger = memory.getSendLedger();
    const sent = ledger.createIntent({
      sourceKind: 'autopilot', sourceId: `${CHAT}:m-1:reply`, sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'Booked for 5', replyToMessageId: 'm-1', policyRevision: 1,
    });
    const claim = ledger.claim(sent.id, 'owner-1');
    expect(claim).toBeDefined();
    if (!claim) return;
    expect(ledger.tryMarkNetworkStarted(sent.id, claim.attempt.id)).toBe(true);
    ledger.accepted(sent.id, claim.attempt.id, 'wamid.booked');
    ledger.createIntent({
      sourceKind: 'autopilot', sourceId: `${CHAT}:m-2:reply`, sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'unrelated', replyToMessageId: 'm-2', policyRevision: 1,
    });
    const found = ledger.intentsForAnsweredMessage(CHAT, 'm-1');
    expect(found.map((intent) => intent.id)).toEqual([sent.id]);
    expect(found[0]?.nativeMessageId).toBe('wamid.booked');

    memory.applyMessageDelete(CHAT, 'm-1', { deletedAt: T0 + 1_000, actor: CHAT });
    const result = applyReplyCorrection({
      intentsForAnsweredMessage: (chat, id) => ledger.intentsForAnsweredMessage(chat, id).map((intent) => ({
        intentId: intent.id, sourceKind: intent.sourceKind, state: intent.state,
        nativeMessageId: intent.nativeMessageId, createdAt: intent.createdAt,
      })),
      pendingDrafts: (chat) => memory.getPendingDrafts(chat),
      getDraft: (id) => memory.getDraft(id),
      expireDraft: (id) => { memory.updateDraftStatus(id, 'expired'); },
      saveDraft: (draft) => { memory.saveDraft(draft); },
      language: () => 'en',
      now: () => Date.now(),
    }, {
      chatId: CHAT, messageId: 'm-1', kind: 'delete', fromMe: false,
      dossierRecords: [commitment('c-1', ['m-1'])],
    });
    expect(result.decision.action).toBe('draft_correction');
    const stored = memory.getDraft(result.draftId ?? '');
    expect(stored?.status).toBe('pending');
    expect(stored?.incomingMessageId).toBe('wamid.booked');
    expect(stored?.incomingText).not.toContain('book me');
    expect(stored?.proposedReply).toBe(replyCorrectionText('delete', 'en'));
  });

  it('declares reply.correction_flagged with ids only', () => {
    const entry = EVENT_CATALOG.find((event) => event.name === 'reply.correction_flagged');
    expect(entry).toBeDefined();
    const emission = mapReplyCorrectionFlagged({
      chatId: CHAT, messageId: 'm-1', kind: 'delete', action: 'draft_correction',
      replyIntentIds: ['intent-1'], commitmentCount: 1, draftId: 'reply-correction:m-1:deleted',
    });
    expect(emission.event).toBe('reply.correction_flagged');
    expect(Object.keys(emission.data).toSorted())
      .toEqual(['action', 'chatId', 'commitmentCount', 'draftId', 'kind', 'messageId', 'replyIntentIds']);
  });
});

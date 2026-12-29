import { describe, expect, it } from 'bun:test';
import type { AgentDraft } from '../src/domain/types';
import { announcingDrafts } from '../src/server/announcing-drafts';

describe('announcing drafts (#931)', () => {
  it('tells the dashboards about each draft it saves or changes', () => {
    const saved = new Map<string, AgentDraft>();
    const events: Array<[string, unknown]> = [];
    const drafts = announcingDrafts({
      saveDraft: (draft) => { saved.set(draft.id, draft); },
      getDraft: (id) => saved.get(id),
      updateDraftStatus: (id, status) => { const draft = saved.get(id); if (draft) draft.status = status; return draft; },
    }, { broadcast: (event, data) => { events.push([event, data]); } });
    drafts.saveDraft({ id: 'd1', chatId: 'c1', incomingMessageId: 'm', incomingText: '', proposedReply: 'hi', reasoning: '', confidence: 1, createdAt: 1, status: 'pending' });
    drafts.updateDraftStatus('d1', 'expired');
    drafts.updateDraftStatus('missing', 'expired');
    expect(events.map(([event]) => event)).toEqual(['new_draft', 'draft_updated']);
    expect(events[1]?.[1]).toEqual({ draftId: 'd1', status: 'expired' });
    expect(drafts.getDraft('d1')?.status).toBe('expired');
  });
});

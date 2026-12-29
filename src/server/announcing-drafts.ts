import { withDraftHold } from '../domain/draft-hold-explanation';
import type { AgentDraft } from '../domain/types';
import type { SSEBroadcaster } from './sse';

interface DraftStoreLike {
  saveDraft(draft: AgentDraft): void;
  getDraft(id: string): AgentDraft | undefined;
  updateDraftStatus(id: string, status: AgentDraft['status']): AgentDraft | undefined;
}

/**
 * A draft store that tells the open dashboards about each draft it saves or expires, so a draft an
 * owner route put in a chat shows in the review list without a reload (#931).
 */
export function announcingDrafts(store: DraftStoreLike, sse: Pick<SSEBroadcaster, 'broadcast'>): DraftStoreLike {
  return {
    saveDraft: (draft) => {
      store.saveDraft(draft);
      sse.broadcast('new_draft', withDraftHold(draft));
    },
    getDraft: (id) => store.getDraft(id),
    updateDraftStatus: (id, status) => {
      const updated = store.updateDraftStatus(id, status);
      if (updated) sse.broadcast('draft_updated', { draftId: id, status: updated.status });
      return updated;
    },
  };
}

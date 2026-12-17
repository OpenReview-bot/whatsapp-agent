import type { MemoryStore } from '../../../domain/memory-store';
import type { CeoExecutiveSettingsStore, CeoFollowUpThread } from './ceo-settings';
import type { AgentDraft, ChatMessage, ExecutiveDraftOrigin } from '../../../domain/types';
import type { SSEEventType } from '../../../server/sse';
import { defaultArabicNormalizer } from '../../../domain/arabic-normalizer';

export interface ExecutiveDraftDeps {
  memoryStore: Pick<MemoryStore, 'saveDraft'>;
  publishSse: (event: SSEEventType, data: unknown) => void;
}

/**
 * Approval mode: an executive message waits on the dashboard for the CEO instead of going out.
 * #308: it carries its purpose and employee, so the CEO's edits teach the executive assistant.
 */
export function saveExecutiveDraft(
  deps: ExecutiveDraftDeps,
  draft: Omit<AgentDraft, 'status' | 'executive'>,
  purpose: ExecutiveDraftOrigin['purpose'],
): void {
  const pending: AgentDraft = { ...draft, status: 'pending', executive: { purpose, employeeChatId: draft.chatId } };
  deps.memoryStore.saveDraft(pending);
  deps.publishSse('new_draft', pending);
  deps.publishSse('chat_updated', { chatId: pending.chatId });
}

/** Starts the follow-up of every CEO command whose draft has gone out since the last look. */
export function startSentCommandFollowUps(deps: {
  store: Pick<CeoExecutiveSettingsStore, 'syncPendingCommands'>;
  memoryStore: Pick<MemoryStore, 'getDraftOutcome'>;
  publishSse: (event: SSEEventType, data: unknown) => void;
  /** #304: approval mode sends the contract briefing when the draft goes out, not into the draft. */
  sendContractBriefing?: (thread: CeoFollowUpThread) => Promise<void>;
}): void {
  for (const thread of deps.store.syncPendingCommands((draftId) => deps.memoryStore.getDraftOutcome(draftId))) {
    deps.publishSse('chat_updated', { chatId: thread.chatId });
    if (thread.contract && deps.sendContractBriefing) {
      void deps.sendContractBriefing(thread).catch(() => {
        // The follow-up is already recorded; a briefing that fails to send is logged by the caller.
      });
    }
  }
}

const URL_PATTERN = /https?:\/\/[^\s<>"']+/giu;
const SHINGLE_WORDS = 3;

/**
 * True when the candidate reveals another person's private chat: it repeats a run of their
 * words (spelling forms and diacritics ignored), or passes on a link of theirs other than the
 * latest one, which is taken as the deliverable.
 */
export function revealsPrivateChat(candidate: string, privateMessages: Pick<ChatMessage, 'text'>[]): boolean {
  const privateLinks = privateMessages.flatMap((message) => message.text.match(URL_PATTERN) ?? []);
  const deliverable = privateLinks.at(-1);
  if ((candidate.match(URL_PATTERN) ?? []).some((link) => link !== deliverable && privateLinks.includes(link))) return true;

  const said = words(candidate);
  return privateMessages.some((message) => {
    const tokens = words(message.text);
    const size = Math.min(SHINGLE_WORDS, tokens.length);
    if (size < 2) return false;
    const runs = shingles(said, size);
    return [...shingles(tokens, size)].some((run) => runs.has(run));
  });
}

function words(text: string): string[] {
  return defaultArabicNormalizer.tokenizeForSearch(text.replace(URL_PATTERN, ' '));
}

function shingles(tokens: string[], size: number): Set<string> {
  const runs = new Set<string>();
  for (let start = 0; start + size <= tokens.length; start++) runs.add(tokens.slice(start, start + size).join(' '));
  return runs;
}

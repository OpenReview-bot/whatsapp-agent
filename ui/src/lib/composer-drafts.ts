import { useEffect, useState } from 'react';

/**
 * #922: what the operator was typing, per chat, for this browser tab only. The thread remounts on
 * every chat switch, so without this the text is lost; nothing here is sent to the server, stored
 * on disk or logged.
 */
const drafts = new Map<string, string>();

export function readComposerDraft(chatId: string | undefined): string {
  return chatId ? drafts.get(chatId) ?? '' : '';
}

/** Keeps a chat's typed text; whitespace-only text is not a draft. */
export function stashComposerDraft(chatId: string | undefined, text: string): void {
  if (!chatId) return;
  if (text.trim() === '') drafts.delete(chatId);
  else drafts.set(chatId, text);
}

/** Forgets a chat's draft once its text was sent, even if the operator already switched away. */
export function clearComposerDraft(chatId: string | undefined): void {
  if (chatId) drafts.delete(chatId);
}

/** The composer text for one chat, restored from its draft and stashed as it changes. */
export function useComposerDraft(chatId: string | undefined): [string, (text: string) => void] {
  const [text, setText] = useState(() => readComposerDraft(chatId));
  useEffect(() => { stashComposerDraft(chatId, text); }, [chatId, text]);
  return [text, setText];
}

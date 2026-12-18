import { useEffect } from 'react';

const COUNT_PREFIX = /^\(\d+\+?\) /;

/** The page title with the number of drafts waiting for the owner's approval in front. */
export function pendingTitle(base: string, count: number): string {
  if (count <= 0) return base;
  return `(${count > 99 ? '99+' : count}) ${base}`;
}

/** Writes the waiting count into a document's title, replacing any count already there. */
export function syncPendingTitle(doc: { title: string }, count: number): void {
  doc.title = pendingTitle(doc.title.replace(COUNT_PREFIX, ''), count);
}

/**
 * Keeps the browser tab title in step with the approval queue, so an owner with the
 * dashboard in a background tab can see that a customer is waiting.
 */
export function usePendingApprovalsTitle(count: number): void {
  useEffect(() => {
    syncPendingTitle(document, count);
  }, [count]);
  useEffect(() => () => syncPendingTitle(document, 0), []);
}

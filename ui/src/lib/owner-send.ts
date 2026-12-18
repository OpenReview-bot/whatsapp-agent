export interface OwnerSendSteps<TMessages> {
  /** Sends or retries the owner's message. Throws only when the request itself failed. */
  send: () => Promise<{ state: string }>;
  /** Reads the thread again so the new message shows with its delivery state. */
  refresh: () => Promise<{ messages: TMessages }>;
  /** False once the owner has moved to another chat. */
  isCurrent: () => boolean;
  apply: (messages: TMessages) => void;
}

/**
 * Sends a message the owner wrote, then refreshes the thread.
 *
 * It throws when the send failed, so the composer keeps the text and says so, after
 * refreshing so the failed message and its Retry button are on screen. A refresh that
 * fails after a successful send does not throw: the message went out, and the next sync
 * shows it. A failed send is reported even if the owner switched chats meanwhile.
 */
export async function sendThenRefresh<TMessages>(steps: OwnerSendSteps<TMessages>): Promise<void> {
  const result = await steps.send();
  const failed = result.state === 'failed';
  try {
    const latest = await steps.refresh();
    // A failed send still refreshes, so its bubble and Retry button show up.
    if (steps.isCurrent()) steps.apply(latest.messages);
  } catch (err) {
    console.warn('[owner-send] Thread refresh after a send failed:', err);
  }
  if (failed) throw new Error('Send failed before reaching WhatsApp');
}

import type { PacingRecord } from './send-ledger-types';

/**
 * #1040: when a customer writes again while a delayed reply (#508) is still waiting, that reply is
 * withdrawn and the next turn answers both messages. The next turn keeps the withdrawn reply's
 * clock, so the whole wait counts from the customer's first unanswered message and stays inside
 * the owner's range instead of restarting with every new message.
 */
export interface WithdrawnReply {
  readonly sourceKind: string;
  readonly pacing?: Pick<PacingRecord, 'sampledDelayMs' | 'burstCloseAt'>;
}

export function replyDelayOrigin(
  burstCloseAt: number,
  withdrawn: ReadonlyArray<WithdrawnReply>,
  maxDelayMs: number,
): number {
  if (maxDelayMs <= 0) return burstCloseAt;
  // A clock older than the range belongs to an exchange that is already over.
  const oldest = burstCloseAt - maxDelayMs;
  let origin = burstCloseAt;
  for (const reply of withdrawn) {
    const pacing = reply.pacing;
    if (reply.sourceKind !== 'autopilot' || !pacing || pacing.sampledDelayMs <= 0) continue;
    if (pacing.burstCloseAt >= oldest && pacing.burstCloseAt < origin) origin = pacing.burstCloseAt;
  }
  return origin;
}

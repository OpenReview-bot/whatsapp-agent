/**
 * #416: bound how many replies autopilot sends in one conversation before a human takes over.
 *
 * The count comes from the send ledger, not a counter column: what went out is the only number that
 * cannot drift from reality, and it survives a restart. The reset is the newest owner send ('ui'),
 * which is what "a human took over" means in the ledger.
 *
 * Pure functions only. The coordinator applies the decision; nothing here sends or saves.
 */
import type { SendIntent } from '../domain/send-ledger';
import { buildHoldHandoffNote } from './automation-standdown';

export interface ReplyCapFacts {
  /** Owner setting; 0 turns the cap off, which is the default. */
  cap: number;
  /** Autopilot replies already sent since the last owner send. */
  used: number;
}

export type ReplyCapDecision =
  | { kind: 'pass' }
  | { kind: 'hold'; used: number; cap: number; handoffNote: string };

const MAX_HANDOFF_QUOTE = 160;

/**
 * Counts the autopilot replies that went out after the newest owner send for this chat.
 * `intents` is newest first, as the ledger returns it. An unset or zero cap never holds.
 */
export function decideReplyCap(facts: ReplyCapFacts, incomingText: string): ReplyCapDecision {
  if (!Number.isFinite(facts.cap) || facts.cap <= 0) return { kind: 'pass' };
  if (facts.used < facts.cap) return { kind: 'pass' };
  return {
    kind: 'hold',
    used: facts.used,
    cap: facts.cap,
    handoffNote: buildHoldHandoffNote(
      `Autopilot sent ${facts.used} of ${facts.cap} allowed replies in this conversation, so this reply is held for the owner.`,
      incomingText
    )
  };
}

/** The newest owner send is the reset boundary: after it, the count starts again at zero. */
export function countAutopilotSinceReset(intents: ReadonlyArray<Pick<SendIntent, 'sourceKind' | 'createdAt'>>): number {
  let used = 0;
  for (const intent of intents) {
    if (intent.sourceKind === 'ui') break;
    if (intent.sourceKind === 'autopilot') used++;
  }
  return used;
}

/** Bounded quote of the customer's last message for the handoff note; no model call, no PII beyond it. */
export function quoteForHandoff(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_HANDOFF_QUOTE);
}

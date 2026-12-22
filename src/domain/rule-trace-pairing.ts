/**
 * #321: pairing a stored rule trace with the reply it produced. A trace is keyed by the inbound
 * message that started the turn; the dashboard shows it beside the outbound reply. Pairing is
 * exact first (the reply names the inbound it answers), then order-based within the loaded
 * window: a trace claims the first outbound message after its inbound that no earlier trace
 * claimed. A trace whose inbound is outside the window pairs with nothing, so a partial history
 * never pins a trace to the wrong reply.
 */
import type { ChatMessage, ClaimGateTrace, DecisionRuleTrace } from './types';

export function attachRuleTraces(
  messages: readonly ChatMessage[],
  traces: ReadonlyMap<string, DecisionRuleTrace>
): ChatMessage[] {
  return attachTurnTraces(messages, traces, (message, trace) => ({ ...message, ruleTrace: trace }));
}

/** #320: the same pairing for claim-gate verdicts, so a sent reply carries the gate record of
 * the turn that produced it beside its rule trace. */
export function attachClaimGateTraces(
  messages: readonly ChatMessage[],
  traces: ReadonlyMap<string, ClaimGateTrace>
): ChatMessage[] {
  return attachTurnTraces(messages, traces, (message, trace) => ({ ...message, claimGate: trace }));
}

function attachTurnTraces<T>(
  messages: readonly ChatMessage[],
  traces: ReadonlyMap<string, T>,
  attach: (message: ChatMessage, trace: T) => ChatMessage
): ChatMessage[] {
  if (traces.size === 0) return [...messages];
  const present = new Set(messages.map((message) => message.id));
  const claimed = new Set<string>();
  const paired = new Map<string, T>();

  for (const message of messages) {
    if (!message.isFromMe || !message.replyToId) continue;
    const trace = traces.get(message.replyToId);
    if (trace && !claimed.has(message.replyToId)) {
      paired.set(message.id, trace);
      claimed.add(message.replyToId);
    }
  }

  const pending: string[] = [];
  for (const message of messages) {
    if (!message.isFromMe) {
      if (traces.has(message.id) && !claimed.has(message.id)) pending.push(message.id);
      continue;
    }
    if (paired.has(message.id) || pending.length === 0) continue;
    const inboundId = pending.shift();
    if (!inboundId) continue;
    const trace = traces.get(inboundId);
    if (trace && present.has(inboundId)) {
      paired.set(message.id, trace);
      claimed.add(inboundId);
    }
  }

  return messages.map((message) => {
    const trace = paired.get(message.id);
    return trace ? attach(message, trace) : message;
  });
}

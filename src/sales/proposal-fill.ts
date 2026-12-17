/**
 * #462 slice 2: fill-from-conversation. The model may suggest a value for a field that is
 * still empty, and only for a field that is still empty, and only when the conversation
 * actually said it. It never writes to a proposal: it returns suggestions for the owner to
 * accept, because a price the customer never agreed to is worse than a blank field.
 */
import type { GeminiClient } from '../ai/gemini-client';
import { isRecord } from '../mcp/records';
import type { ProposalItem, SalesProposal } from './proposal-store';

export type FillTargetKind = 'item_price';

export interface FillTarget {
  kind: FillTargetKind;
  itemId: string;
  description: string;
}

export interface FillSuggestion {
  target: FillTarget;
  /** Whole cents. A price is never a float and never negative. */
  value: number;
  /** The customer's own words, verbatim, that justify the value. */
  evidence: string;
}

export type FillRejectionReason = 'not_a_target' | 'invalid_value' | 'ungrounded';

export interface FillResult {
  targets: FillTarget[];
  suggestions: FillSuggestion[];
  rejected: { itemId: string; reason: FillRejectionReason }[];
}

/** Only a line without a price is a target: a suggestion may not overwrite a resolved price. */
export function proposalFillTargets(proposal: SalesProposal): FillTarget[] {
  return proposal.items
    .filter((item) => item.unitPriceCents === undefined)
    .map((item) => ({ kind: 'item_price' as const, itemId: item.id, description: item.description }));
}

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();

function parseSuggestions(text: string): unknown[] {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export interface SuggestProposalFillDeps {
  model: Pick<GeminiClient, 'generateContent'>;
}

/**
 * Asks the model for values, then keeps only what the conversation can prove. Every
 * rejection is reported rather than dropped silently, so the owner can see that a value
 * was proposed and why it was not offered.
 */
export async function suggestProposalFill(
  deps: SuggestProposalFillDeps,
  input: { proposal: SalesProposal; transcript: readonly { text: string }[] }
): Promise<FillResult> {
  const targets = proposalFillTargets(input.proposal);
  if (targets.length === 0) return { targets, suggestions: [], rejected: [] };
  const conversation = input.transcript.map((message) => message.text).filter((text) => text.trim().length > 0);
  const prompt = [
    'You fill empty fields of a commercial proposal from a WhatsApp conversation.',
    'Rules: only the fields listed; only values the conversation states or unambiguously implies;',
    'quote the exact customer sentence as evidence; never invent a price; if unsure, omit the field.',
    'Reply with a JSON array only, each item {"itemId": string, "value": number, "evidence": string}.',
    'Values are whole cents.',
    `Fields: ${JSON.stringify(targets.map((target) => ({ itemId: target.itemId, description: target.description })))}`,
    `Conversation:\n${conversation.map((text) => `- ${text}`).join('\n')}`,
  ].join('\n');
  let raw = '';
  try {
    const response = await deps.model.generateContent([{ role: 'user', parts: [{ text: prompt }] }], {
      model: 'gemini-3.8-flash', temperature: 0.1, maxOutputTokens: 600,
    });
    raw = response.text ?? '';
  } catch {
    // A model failure is an empty suggestion set, never a failed proposal.
    return { targets, suggestions: [], rejected: [] };
  }
  const byId = new Map<string, ProposalItem>(input.proposal.items.map((item) => [item.id, item]));
  const targetIds = new Set(targets.map((target) => target.itemId));
  const haystack = normalize(conversation.join('\n'));
  const suggestions: FillSuggestion[] = [];
  const rejected: { itemId: string; reason: FillRejectionReason }[] = [];
  for (const candidate of parseSuggestions(raw)) {
    if (!isRecord(candidate)) continue;
    const itemId = typeof candidate.itemId === 'string' ? candidate.itemId : '';
    if (!targetIds.has(itemId)) {
      rejected.push({ itemId, reason: 'not_a_target' });
      continue;
    }
    const value = candidate.value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      rejected.push({ itemId, reason: 'invalid_value' });
      continue;
    }
    const evidence = typeof candidate.evidence === 'string' ? candidate.evidence : '';
    if (!evidence.trim() || !haystack.includes(normalize(evidence))) {
      rejected.push({ itemId, reason: 'ungrounded' });
      continue;
    }
    const item = byId.get(itemId);
    if (!item) {
      rejected.push({ itemId, reason: 'not_a_target' });
      continue;
    }
    suggestions.push({ target: { kind: 'item_price', itemId, description: item.description }, value, evidence: evidence.trim() });
  }
  return { targets, suggestions, rejected };
}

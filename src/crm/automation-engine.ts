import type { ContactDossier, ContactStage } from '../domain/types';
import type { InteractiveSelection } from '../domain/interactive-message';
import type { PollResults, PollVoteSelection } from '../domain/poll-message';
import type { AutomationAction, AutomationRule } from './types';

export interface AutomationEvalInput {
  event: 'inbound_message' | 'new_contact' | 'stage_changed' | 'poll_vote' | 'poll_closed';
  text?: string;
  toStage?: ContactStage;
  /** #418: tap resolution for this inbound turn, when the customer tapped a choice. */
  selection?: InteractiveSelection;
  /** #497: vote resolution for this poll event, when a vote was applied. */
  pollSelection?: PollVoteSelection;
  /** #497: final results for a poll_closed event. */
  pollResults?: PollResults;
}

export interface AutomationMatch {
  ruleId: string;
  ruleName: string;
  actions: AutomationAction[];
}

const MAX_REGEX_PATTERN_LEN = 128;
const MAX_EVAL_TEXT_LEN = 2000;
const ALLOWED_REGEX_FLAGS = new Set(['i', 'm', 'u']);

/**
 * Compile a user-defined regex safely with length and flag bounds.
 * Rejects nested quantifiers like `(a+)+` to prevent ReDoS.
 */
export function compileSafeRegex(pattern: string, flags = 'i'): RegExp | null {
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LEN) return null;
  if (/([+*?}]|\{\d+,\d*\})\s*\)\s*[+*?]/.test(pattern)) return null;
  const cleanFlags = [...new Set(flags.split(''))]
    .filter((f) => ALLOWED_REGEX_FLAGS.has(f))
    .join('');
  try {
    return new RegExp(pattern, cleanFlags);
  } catch {
    return null;
  }
}

export function interpolateTemplate(
  template: string,
  contact?: Pick<ContactDossier, 'name' | 'phone' | 'stage'> | null,
): string {
  const name = contact?.name?.trim() || 'there';
  const phone = contact?.phone?.trim() || '';
  const stage = contact?.stage || 'lead';
  return template
    .replace(/\{\{\s*name\s*\}\}/gi, name)
    .replace(/\{\{\s*contact_name\s*\}\}/gi, name)
    .replace(/\{\{\s*phone\s*\}\}/gi, phone)
    .replace(/\{\{\s*stage\s*\}\}/gi, stage);
}

export function matchesRule(rule: AutomationRule, input: AutomationEvalInput): boolean {
  if (!rule.enabled) return false;
  const trigger = rule.trigger;

  if (trigger.type === 'new_contact') {
    return input.event === 'new_contact';
  }
  if (trigger.type === 'stage_changed') {
    if (input.event !== 'stage_changed') return false;
    return !trigger.toStage || trigger.toStage === input.toStage;
  }

  // #497: only an applied vote is deterministic intent; stale, unchanged,
  // closed, expired and invalid votes never fire what a fresh vote would.
  if (trigger.type === 'poll_vote') {
    if (input.event !== 'poll_vote' || input.pollSelection?.status !== 'applied') return false;
    const narrowed = trigger.optionIndexes?.length
      ? input.pollSelection.selectedIndexes.some((index) => trigger.optionIndexes?.includes(index))
      : true;
    if (!narrowed) return false;
    if (trigger.minVotes === undefined) return true;
    // Threshold semantics: fire on the crossing vote only (tally rose from
    // below minVotes to at least minVotes with this vote).
    return input.pollSelection.crossedThresholds.some((crossed) =>
      crossed.votes >= (trigger.minVotes ?? 0) && crossed.votes - 1 < (trigger.minVotes ?? 0) &&
      (!trigger.optionIndexes?.length || trigger.optionIndexes.includes(crossed.optionIndex)));
  }

  if (trigger.type === 'poll_closed') {
    if (input.event !== 'poll_closed' || !input.pollResults) return false;
    if (!trigger.optionIndexes?.length) return true;
    const winnerVotes = Math.max(0, ...input.pollResults.options.map((option) => option.votes));
    return input.pollResults.options.some((option) =>
      option.votes === winnerVotes && winnerVotes > 0 && trigger.optionIndexes?.includes(option.index));
  }

  if (input.event !== 'inbound_message') return false;

  // #418: only a matched tap is a deterministic selection; stale, expired and
  // unknown taps must never fire the action a fresh tap would.
  if (trigger.type === 'interactive_selection') {
    if (input.selection?.status !== 'matched') return false;
    return !trigger.selectionIds?.length || trigger.selectionIds.includes(input.selection.selectedId);
  }

  const rawText = (input.text ?? '').slice(0, MAX_EVAL_TEXT_LEN).trim();
  if (!rawText) return false;

  if (trigger.type === 'keyword_contains') {
    const haystack = trigger.caseSensitive ? rawText : rawText.toLowerCase();
    return trigger.keywords.some((kw) => {
      const needle = (trigger.caseSensitive ? kw : kw.toLowerCase()).trim();
      return needle.length > 0 && haystack.includes(needle);
    });
  }

  if (trigger.type === 'keyword_exact') {
    const target = trigger.caseSensitive ? rawText : rawText.toLowerCase();
    return trigger.keywords.some((kw) => {
      const needle = (trigger.caseSensitive ? kw : kw.toLowerCase()).trim();
      return needle.length > 0 && target === needle;
    });
  }

  if (trigger.type === 'regex') {
    const re = compileSafeRegex(trigger.pattern, trigger.flags);
    return re ? re.test(rawText) : false;
  }

  return false;
}

export function evaluateAutomations(
  rules: readonly AutomationRule[],
  input: AutomationEvalInput,
): AutomationMatch[] {
  const sorted = rules.toSorted((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  const matches: AutomationMatch[] = [];
  for (const rule of sorted) {
    if (matchesRule(rule, input)) {
      matches.push({
        ruleId: rule.id,
        ruleName: rule.name,
        actions: rule.actions,
      });
    }
  }
  return matches;
}

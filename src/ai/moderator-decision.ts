import type { AutonomyAction, ContactStage, GroupIntervention } from '../domain/types';
import { validateInteractivePayload, type InteractivePayload } from '../domain/interactive-message';
import { validatePollPayload, type PollPayload } from '../domain/poll-message';
import { parseShareSelection, type ShareSelection } from '../domain/shareable-sources';
import { isPoisonedMemoryCandidate } from '../domain/prompt-injection-guard';
import { isModeratorIntent } from '../domain/moderator-intents';
import type { ReactionProposal } from '../domain/reaction-guard';
import { isRecord } from './response-validation';
import { parseDecisionChecks, type DecisionChecks } from './decision-checks';

/**
 * #316 (WA-AUDIT): the one decision contract the moderator accepts from a model, on every
 * generation branch. Model text reaches a customer only as `replyText` of a parsed decision.
 */
import type { CustomerTurnState } from '../domain/customer-state';
import { parseCustomerTurnState } from '../domain/customer-state';

export interface ModeratorOutput {
  action: AutonomyAction;
  intent: string;
  replyText?: string;
  sendAsVoiceNote: boolean;
  reasoning: string;
  /** 0 when the model gave none or gave something outside [0, 1]. */
  confidence: number;
  /** #329: the model's reaction and its own judgement of fit; the reaction guard decides. */
  reaction?: ReactionProposal;
  extractedFacts?: string[];
  extractedCommitments?: string[];
  contactStage?: ContactStage;
  /** #292: set when the model flags a group reply as sensitive; see NOT_FLAGGED for what reads as no flag. */
  groupIntervention?: GroupIntervention;
  /** #418: reply buttons/list offered with the reply; validated against Meta's caps. */
  interactive?: InteractivePayload;
  /** #497: native poll offered with the reply; validated against WhatsApp's poll caps. */
  poll?: PollPayload;
  /** #622: configured location/card chosen by id; payload fields can never ride here. */
  shareSelection?: ShareSelection;
  /** #461: the bookable service the model named, ids only; the agenda offers verified slots. */
  bookingSelection?: { serviceId: string; providerId: string };
  /** #322: the checks the model stated before writing the reply, when it stated any code can read. */
  checks?: DecisionChecks;
  /** #294: what this turn says about where the conversation is going; absent when it does not parse. */
  customerState?: CustomerTurnState;
}

export type ParsedModeratorOutput = { ok: true; value: ModeratorOutput } | { ok: false; error: string };

/** Intent recorded when model output does not parse; the turn is held for the owner. */
export const UNPARSEABLE_INTENT = 'unparseable_model_output';

/** A missing intent stays 'unspecified'; a label the prompt never offered reads as 'other'. */
function intentOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return 'unspecified';
  const intent = value.trim();
  return isModeratorIntent(intent) ? intent : 'other';
}

/** Keeps a label that was read as 'other' visible to the owner reviewing the turn. */
function reasoningOf(reasoning: unknown, intent: unknown): string {
  const text = typeof reasoning === 'string' ? reasoning : '';
  const label = typeof intent === 'string' ? intent.trim() : '';
  return label && !isModeratorIntent(label) ? `[model intent: ${label.slice(0, 80)}] ${text}`.trimEnd() : text;
}

/**
 * #448 L6: the actions the prompt offers, and only those. `act` stays an
 * internal AutonomyAction (policy rules, JEPA/RSI), but a model that emits it
 * produced an unoffered action, so the turn fails closed to a hold (#317).
 */
const ACTIONS: readonly AutonomyAction[] = ['reply', 'draft', 'ignore', 'human'];
const STAGES: readonly ContactStage[] = ['lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'];
const GROUP_INTERVENTIONS: readonly GroupIntervention[] = ['correction', 'dispute', 'personal'];
/** Ways a model writes "no flag"; the prompt shows the field as null, which some models echo as text. */
const NOT_FLAGGED: ReadonlySet<unknown> = new Set([undefined, null, false, '', 'none', 'null', 'false', 'no', 'n/a']);
const FENCE_TAG = /^[\w-]*/;

function reactionOf(value: unknown): ReactionProposal | undefined {
  if (!isRecord(value) || typeof value.emoji !== 'string' || !value.emoji.trim()) return undefined;
  return {
    emoji: value.emoji.trim(),
    fit: value.fit === 'clear' ? 'clear' : 'unsure',
    reason: typeof value.reason === 'string' ? value.reason : '',
  };
}

/** #461: a booking service/provider id the model may name — slug characters only, bounded. */
const bookingIdOk = (candidate: unknown): candidate is string =>
  typeof candidate === 'string' && /^[a-zA-Z0-9:_-]{1,80}$/.test(candidate);

const isAction = (value: unknown): value is AutonomyAction => ACTIONS.some((action) => action === value);
const isStage = (value: unknown): value is ContactStage => STAGES.some((stage) => stage === value);
/** Fails closed: any flag outside the named kinds still holds the reply, as 'unspecified'. */
function groupInterventionOf(value: unknown): GroupIntervention | undefined {
  const flag = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (NOT_FLAGGED.has(flag)) return undefined;
  return GROUP_INTERVENTIONS.find((kind) => kind === flag) ?? 'unspecified';
}

/** Strings only, without prompt-injection or memory-poisoning candidates. */
function memoryCandidates(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item: unknown): item is string => typeof item === 'string' && !isPoisonedMemoryCandidate(item));
}

function confidenceOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0;
}

/** True when the text opens with a ``` or ~~~ code fence. */
export function startsWithFence(text: string): boolean {
  const start = text.trimStart();
  return start.startsWith('```') || start.startsWith('~~~');
}

/** Removes one ``` or ~~~ fence around the whole text, in one linear pass. */
function stripFence(raw: string): string {
  const text = raw.trim();
  const fence = text.slice(0, 3);
  if ((fence !== '```' && fence !== '~~~') || text.length < 6 || !text.endsWith(fence)) return raw;
  const inner = text.slice(3, -3);
  return inner.slice(FENCE_TAG.exec(inner)?.[0].length ?? 0).trim();
}

/** Strips one surrounding code fence and validates the result against the decision contract. */
export function parseModeratorDecision(raw: string): ParsedModeratorOutput {
  const body = stripFence(raw);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, error: 'not_json' };
  }
  if (!isRecord(value)) return { ok: false, error: 'not_an_object' };
  if (!isAction(value.action)) return { ok: false, error: 'invalid_action' };
  if (value.replyText !== undefined && value.replyText !== null && typeof value.replyText !== 'string') {
    return { ok: false, error: 'invalid_reply_text' };
  }
  const replyText = typeof value.replyText === 'string' ? value.replyText : undefined;
  // #418: an interactive prompt the model offered must satisfy Meta's caps or
  // the whole decision fails closed, like an invalid replyText.
  let interactive: InteractivePayload | undefined;
  if (value.interactive !== undefined && value.interactive !== null) {
    const validated = validateInteractivePayload(value.interactive);
    if (!validated.ok) return { ok: false, error: 'invalid_interactive' };
    interactive = validated.value;
  }
  // #497: a native poll the model offered must satisfy WhatsApp's poll caps
  // or the whole decision fails closed, like an invalid interactive prompt.
  let poll: PollPayload | undefined;
  if (value.poll !== undefined && value.poll !== null) {
    const validated = validatePollPayload(value.poll);
    if (!validated.ok) return { ok: false, error: 'invalid_poll' };
    poll = validated.value;
  }
  // #622: a share selection is an id and nothing else; a model that tries to
  // supply coordinates or card fields fails the whole decision closed.
  let shareSelection: ShareSelection | undefined;
  if (value.shareSelection !== undefined && value.shareSelection !== null) {
    shareSelection = parseShareSelection(value.shareSelection);
    if (!shareSelection) return { ok: false, error: 'invalid_share_selection' };
  }
  // #461: a booking selection is ids only — a model that attaches a time or
  // any other field fails the whole decision closed, so a model-invented
  // slot can never reach the agenda.
  let bookingSelection: { serviceId: string; providerId: string } | undefined;
  if (value.bookingSelection !== undefined && value.bookingSelection !== null) {
    const selection = value.bookingSelection;
    if (!isRecord(selection) || Object.keys(selection).some(key => key !== 'serviceId' && key !== 'providerId') ||
        !bookingIdOk(selection.serviceId) || !bookingIdOk(selection.providerId)) {
      return { ok: false, error: 'invalid_booking_selection' };
    }
    bookingSelection = { serviceId: selection.serviceId, providerId: selection.providerId };
  }
  return {
    ok: true,
    value: {
      action: value.action,
      intent: intentOf(value.intent),
      replyText,
      sendAsVoiceNote: value.sendAsVoiceNote === true,
      reasoning: reasoningOf(value.reasoning, value.intent),
      confidence: confidenceOf(value.confidence),
      reaction: reactionOf(value.reaction),
      extractedFacts: memoryCandidates(value.extractedFacts),
      extractedCommitments: memoryCandidates(value.extractedCommitments),
      contactStage: isStage(value.contactStage) ? value.contactStage : undefined,
      groupIntervention: groupInterventionOf(value.groupIntervention),
      ...(interactive ? { interactive } : {}),
      ...(poll ? { poll } : {}),
      ...(shareSelection ? { shareSelection } : {}),
      ...(bookingSelection ? { bookingSelection } : {}),
      checks: parseDecisionChecks(value.checks),
      // #294: the turn is stamped with its own time by the caller; an unreadable reading is dropped,
      // never guessed, because the floor it sets can hold a real reply.
      customerState: parseCustomerTurnState(value.customerState, 0),
    },
  };
}

/**
 * True when the text is an answer in the decision format; used to decide
 * whether a JSON-mode synthesis call is needed. #448 L6: a decision that
 * names an action the prompt never offered (such as `act`) is still an
 * answer: it fails closed to a hold in the moderator, and is never re-asked,
 * because a synthesized retry could drop flags like groupIntervention and
 * come back as a sendable reply.
 */
export function isModeratorDecision(raw: string): boolean {
  const parsed = parseModeratorDecision(raw);
  if (parsed.ok) return true;
  if (parsed.error !== 'invalid_action') return false;
  try {
    const value: unknown = JSON.parse(stripFence(raw));
    return isRecord(value) && typeof value.action === 'string' && value.action.trim().length > 0;
  } catch {
    return false;
  }
}

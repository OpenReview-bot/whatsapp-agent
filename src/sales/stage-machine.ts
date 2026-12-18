import { isRecord } from '../mcp/records';
import { isSalesStage, type SalesQualification, type SalesStage } from './types';

/**
 * #460: the code-owned sales-stage transition graph. The model proposes stage
 * changes, but only transitions listed here may ever persist; `post_sale` and
 * `lost` are terminal for model writes and reopen only through the owner path.
 * Same-stage updates are always a no-op success and are not listed per stage.
 */
export const STAGE_TRANSITIONS: Record<SalesStage, readonly SalesStage[]> = {
  discovery: ['value_framing', 'lost'],
  value_framing: ['objection_handling', 'closing', 'lost'],
  objection_handling: ['value_framing', 'closing', 'lost'],
  closing: ['post_sale', 'lost'],
  post_sale: [],
  lost: []
};

/** The stage every new deal implicitly starts from before its first write. */
export const INITIAL_STAGE: SalesStage = 'discovery';

export function validNextStages(from: SalesStage): SalesStage[] {
  return [...STAGE_TRANSITIONS[from]];
}

export function isLegalTransition(from: SalesStage, to: SalesStage): boolean {
  return from === to || STAGE_TRANSITIONS[from].includes(to);
}

export function isTerminalStage(stage: SalesStage): boolean {
  return STAGE_TRANSITIONS[stage].length === 0;
}

/**
 * Nearest legal advance toward `desired`: the first step of the shortest graph
 * path from `from` to `desired`, or `from` itself when no path exists (terminal
 * stages, regressions the graph does not allow). Deterministic paths clamp with
 * this; model paths get the teaching error below instead.
 */
export function clampToLegalAdvance(from: SalesStage, desired: SalesStage): SalesStage {
  if (isLegalTransition(from, desired)) return desired;
  const visited = new Set<SalesStage>([from]);
  const queue: Array<{ stage: SalesStage; firstStep: SalesStage }> = STAGE_TRANSITIONS[from].map((next) => ({
    stage: next,
    firstStep: next
  }));
  for (let head = 0; head < queue.length; head += 1) {
    const entry = queue[head];
    if (!entry || visited.has(entry.stage)) continue;
    visited.add(entry.stage);
    if (entry.stage === desired) return entry.firstStep;
    for (const next of STAGE_TRANSITIONS[entry.stage]) queue.push({ stage: next, firstStep: entry.firstStep });
  }
  return from;
}

export interface StageTeachingError {
  code: 'illegal_stage_transition';
  current: SalesStage;
  attempted: SalesStage;
  validNext: SalesStage[];
  message: string;
}

export function stageTeachingError(current: SalesStage, attempted: SalesStage): StageTeachingError {
  const validNext = validNextStages(current);
  const validText = validNext.length ? validNext.join(', ') : 'none (terminal stage; only the owner can reopen)';
  return {
    code: 'illegal_stage_transition',
    current,
    attempted,
    validNext,
    message: `Deal is at stage "${current}"; "${attempted}" is not a legal next stage. Valid next stages: ${validText}. Stay at "${current}" or advance to one of the valid stages.`
  };
}

export class StageTransitionError extends Error {
  readonly teaching: StageTeachingError;
  constructor(current: SalesStage, attempted: SalesStage) {
    const teaching = stageTeachingError(current, attempted);
    super(teaching.message);
    this.name = 'StageTransitionError';
    this.teaching = teaching;
  }
}

export class VacuousNextActionError extends Error {
  readonly code = 'vacuous_next_action';
  constructor(action: string) {
    super(
      `nextBestAction "${action}" is not a concrete action. Name the specific artifact or step, e.g. "Send the starter bundle quote with delivery date".`
    );
    this.name = 'VacuousNextActionError';
  }
}

const QUALIFICATION_KEYS = ['budget', 'authority', 'need', 'timeline'] as const;
export const QUALIFICATION_VALUE_MAX = 200;

/**
 * Strict BANT whitelist: only the four slots, each a short string. Any extra
 * key, non-string value, or over-long value rejects the whole payload so a
 * forged field can never ride along into storage.
 */
type QualificationKey = (typeof QUALIFICATION_KEYS)[number];

function isQualificationKey(key: string): key is QualificationKey {
  return (QUALIFICATION_KEYS as readonly string[]).includes(key);
}

export function parseQualification(value: unknown): SalesQualification | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const out: SalesQualification = {};
  for (const key of Object.keys(value)) {
    if (!isQualificationKey(key)) return null;
    const slot = value[key];
    if (typeof slot !== 'string' || slot.length > QUALIFICATION_VALUE_MAX) return null;
    const trimmed = slot.trim();
    if (trimmed) out[key] = trimmed;
  }
  return out;
}

/** A deal counts as qualified only when all four BANT slots are known. */
export function isQualified(qualification: SalesQualification): boolean {
  return QUALIFICATION_KEYS.every((key) => Boolean(qualification[key]?.trim()));
}

export function mergeQualification(base: SalesQualification, patch: SalesQualification): SalesQualification {
  const merged: SalesQualification = { ...base };
  for (const key of QUALIFICATION_KEYS) {
    if (patch[key]?.trim()) merged[key] = patch[key];
  }
  return merged;
}

function normalizeActionText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // Arabic diacritics
    .replace(/ـ/g, '') // tatweel
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^a-z0-9؀-ۿ\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Verb phrases that describe talking to the customer without naming any
// concrete artifact or step. An action made only of these (plus generic
// filler) teaches nothing and is rejected; a concrete object saves it.
const VACUOUS_PHRASES = [
  'respond to the customer', 'respond to customer', 'reply to the customer', 'reply to customer',
  'contact the customer', 'contact customer', 'follow up', 'followup', 'send a message',
  'send message', 'message the customer', 'reach out', 'check in', 'talk to the customer',
  'الرد علي العميل', 'رد علي العميل', 'متابعه العميل', 'متابعه', 'التواصل مع العميل',
  'تواصل مع العميل', 'ارسال رساله', 'ابعت رساله', 'كلم العميل', 'التكلم مع العميل'
];
const GENERIC_FILLER = new Set([
  'the', 'a', 'an', 'to', 'with', 'customer', 'client', 'lead', 'him', 'her', 'them', 'later',
  'soon', 'again', 'please', 'العميل', 'مع', 'علي', 'الي', 'بعدين', 'لاحقا', 'قريبا'
]);

export function isVacuousNextAction(action: string): boolean {
  const normalized = normalizeActionText(action);
  if (normalized.length < 8) return true;
  let rest = ` ${normalized} `;
  for (const phrase of VACUOUS_PHRASES) {
    rest = rest.split(` ${phrase} `).join(' ');
    rest = rest.split(` ${phrase}`).join(' ');
  }
  const substantive = rest
    .trim()
    .split(/\s+/)
    .filter((word) => word && !GENERIC_FILLER.has(word));
  return substantive.length === 0;
}

export class InvalidQualificationError extends Error {
  readonly code = 'invalid_qualification';
  constructor() {
    super(
      `qualification must contain only budget, authority, need, timeline string slots of at most ${QUALIFICATION_VALUE_MAX} characters`
    );
    this.name = 'InvalidQualificationError';
  }
}

export function assertConcreteNextAction(action: string): void {
  if (isVacuousNextAction(action)) throw new VacuousNextActionError(action);
}

export function parseStage(value: unknown): SalesStage | null {
  return isSalesStage(value) ? value : null;
}

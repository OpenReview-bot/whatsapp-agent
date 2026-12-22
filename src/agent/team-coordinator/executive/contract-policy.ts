import { isRecord } from '../../../domain/sqlite-values';
import type { DelegationContract, ExecutiveExecutionMode } from './ceo-settings';

/**
 * #304 remainder: what a contract's criticality and authority actually change.
 * Criticality was stored but inert; this module is the single policy every
 * write and every follow-up decision reads, so the bands mean the same thing
 * at capture, at edit, and in the autopilot.
 */

export type ContractSignal = 'money' | 'client' | 'legal' | 'production';

export type Criticality = DelegationContract['criticality'];

const CRITICALITY_RANK: Record<Criticality, number> = { low: 0, normal: 1, high: 2 };

const SIGNALS: readonly ContractSignal[] = ['money', 'client', 'legal', 'production'];

/** Whole-word signals in the CEO's own terms, English and Arabic. */
const SIGNAL_WORDS: Record<ContractSignal, ReadonlySet<string>> = {
  money: new Set([
    'money', 'payment', 'payments', 'pay', 'paid', 'invoice', 'invoices', 'budget', 'salary', 'salaries',
    'refund', 'transfer', 'wire', 'price', 'pricing', 'cost', 'costs', 'egp', 'usd', 'finance', 'financial',
    'فلوس', 'مال', 'مالية', 'مالي', 'دفع', 'ادفع', 'ميزانية', 'فاتورة', 'فواتير', 'مرتب', 'مرتبات', 'راتب',
    'تحويل', 'حوال', 'حول', 'سعر', 'اسعار', 'أسعار', 'تكلفة', 'تكاليف', 'مبلغ', 'كاش',
  ]),
  client: new Set([
    'client', 'clients', 'customer', 'customers',
    'عميل', 'عملاء', 'زبون', 'زباين',
  ]),
  legal: new Set([
    'legal', 'lawyer', 'lawyers', 'lawsuit', 'court', 'compliance', 'contractual', 'nda',
    'قانوني', 'قانونية', 'محامي', 'محكمة', 'قضية', 'قضايا', 'امتثال',
  ]),
  production: new Set([
    'production', 'deploy', 'deployment', 'release', 'outage', 'prod', 'live',
    'انتاج', 'إنتاج', 'برودكشن', 'لايف',
  ]),
};

const ARABIC_DIACRITICS = /[\u064B-\u0652\u0640]/g;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

/** Linear token scan: whole words only, so "payload" never reads as a payment. */
function contractWords(contract: Pick<DelegationContract, 'deliverable' | 'doneWhen' | 'scopeNotes'>): string[] {
  const text = [contract.deliverable, ...contract.doneWhen, contract.scopeNotes ?? '']
    .join(' ')
    .toLowerCase()
    .replace(ARABIC_DIACRITICS, '');
  return text.split(WORD_SPLIT).filter((word) => word.length > 0);
}

function wordMatches(word: string, words: ReadonlySet<string>): boolean {
  if (words.has(word)) return true;
  // Arabic definite article: "العميل" is the client signal "عميل".
  return word.startsWith('ال') && words.has(word.slice(2));
}

/** The risk signals the contract text itself carries, in a stable order. */
export function contractSignals(
  contract: Pick<DelegationContract, 'deliverable' | 'doneWhen' | 'scopeNotes'>,
): ContractSignal[] {
  const found = new Set<ContractSignal>();
  for (const word of contractWords(contract)) {
    for (const signal of SIGNALS) {
      if (!found.has(signal) && wordMatches(word, SIGNAL_WORDS[signal])) found.add(signal);
    }
    if (found.size === SIGNALS.length) break;
  }
  return SIGNALS.filter((signal) => found.has(signal));
}

/**
 * The lowest criticality this contract may sit at: risk signals mean high;
 * work that needs the CEO's approval, or has no deadline to be late against,
 * never sits at low.
 */
export function criticalityFloor(
  contract: Pick<DelegationContract, 'deliverable' | 'doneWhen' | 'scopeNotes' | 'authority' | 'dueAt'>,
): Criticality {
  if (contractSignals(contract).length > 0) return 'high';
  if (contract.authority === 'needs_ceo_approval' || contract.dueAt === null) return 'normal';
  return 'low';
}

/**
 * Applies the floor in the single contract write path. Criticality only ever
 * rises, and high work never verifies itself: a 'none' verifier on a high
 * contract is raised to the CEO (#305 keeps auto-accept off by default, and
 * 'none' below high keeps meaning exactly what it meant).
 */
export function applyContractPolicy(contract: DelegationContract): DelegationContract {
  const floor = criticalityFloor(contract);
  const criticality = CRITICALITY_RANK[contract.criticality] >= CRITICALITY_RANK[floor] ? contract.criticality : floor;
  const verifier = criticality === 'high' && contract.verifier === 'none' ? 'ceo' : contract.verifier;
  if (criticality === contract.criticality && verifier === contract.verifier) return contract;
  return { ...contract, criticality, verifier };
}

/** Proposed Solution 6: a guarded contract drafts its task messages for approval. */
export function effectiveExecutionMode(
  globalMode: ExecutiveExecutionMode,
  contract: DelegationContract | null | undefined,
): ExecutiveExecutionMode {
  if (globalMode === 'approval') return 'approval';
  if (contract && (contract.authority === 'needs_ceo_approval' || contract.criticality === 'high')) return 'approval';
  return 'direct';
}

/** High work reaches the CEO at half the nudge limit; the limit never drops below one. */
export function nudgeLimitFor(contract: DelegationContract | null | undefined, intervalCount: number): number {
  if (intervalCount <= 0) return 0;
  if (contract?.criticality !== 'high') return intervalCount;
  return Math.max(1, Math.ceil(intervalCount / 2));
}

/** Minutes a private check-in waits for an answer before the CEO is told. */
export function checkInWindowMinutesFor(contract: DelegationContract | null | undefined): number {
  return contract?.criticality === 'high' ? 30 : 60;
}

/** Missed agreed times that get a private check-in; the next miss goes to the CEO. */
export function maxPrivateCheckInsFor(contract: DelegationContract | null | undefined): number {
  return contract?.criticality === 'high' ? 1 : 2;
}

/** True once the contract's own deadline has passed. */
export function isContractPastDue(contract: DelegationContract | null | undefined, now: number): boolean {
  return contract !== null && contract !== undefined && contract.dueAt !== null && now > contract.dueAt;
}

export type ContractInput = Omit<DelegationContract, 'revision'>;

/** Largest timestamp a JavaScript Date can hold; anything past it is an Invalid Date. */
export const MAX_CONTRACT_DUE_AT_MS = 8.64e15;

/** The stored-contract reader refuses a JSON snapshot longer than this. */
export const MAX_CONTRACT_SNAPSHOT_CHARS = 8_192;

/** True when `value` is a millisecond timestamp a Date can represent (and the reader accepts). */
export function isValidContractDueAt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_CONTRACT_DUE_AT_MS;
}

export type ContractValidation =
  | { ok: true; contract: ContractInput }
  | { ok: false; error: string };

function validCheckIn(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 5 && value <= 10_080;
}

/**
 * Strict validation for a contract written through an edit surface. Bounds
 * mirror the stored-contract reader, so anything accepted here reads back.
 */
export function validateDelegationContract(value: unknown): ContractValidation {
  if (!isRecord(value)) return { ok: false, error: 'contract must be an object' };
  const { deliverable, doneWhen, dueAt, authority, scopeNotes, checkInEveryMinutes, verifier, criticality } = value;
  if (typeof deliverable !== 'string' || !deliverable.trim() || deliverable.length > 300) {
    return { ok: false, error: 'deliverable must be 1-300 characters' };
  }
  if (!Array.isArray(doneWhen) || doneWhen.length < 1 || doneWhen.length > 3 ||
      !doneWhen.every((entry): entry is string => typeof entry === 'string' && !!entry.trim() && entry.length <= 200)) {
    return { ok: false, error: 'doneWhen must hold 1-3 criteria of at most 200 characters' };
  }
  if (dueAt !== null && !isValidContractDueAt(dueAt)) {
    return { ok: false, error: 'dueAt must be null or a millisecond timestamp' };
  }
  if (authority !== 'report_only' && authority !== 'decide_within_scope' && authority !== 'needs_ceo_approval') {
    return { ok: false, error: 'authority must be report_only, decide_within_scope or needs_ceo_approval' };
  }
  if (scopeNotes !== null && (typeof scopeNotes !== 'string' || scopeNotes.length > 2_000)) {
    return { ok: false, error: 'scopeNotes must be null or at most 2000 characters' };
  }
  if (checkInEveryMinutes !== null && !validCheckIn(checkInEveryMinutes)) {
    return { ok: false, error: 'checkInEveryMinutes must be null or 5-10080 minutes' };
  }
  const rosterVerifier = isRecord(verifier) && typeof verifier.rosterMemberId === 'string' &&
      verifier.rosterMemberId.trim().length > 0 && verifier.rosterMemberId.length <= 200
    ? { rosterMemberId: verifier.rosterMemberId }
    : null;
  if (verifier !== 'ceo' && verifier !== 'none' && rosterVerifier === null) {
    return { ok: false, error: 'verifier must be ceo or none' };
  }
  // A roster member cannot settle a completion claim yet (only the verified CEO can), so the edit
  // surface refuses that choice rather than naming someone who has no way to accept the work.
  if (rosterVerifier !== null) {
    return { ok: false, error: 'a roster member cannot verify completion yet; choose ceo or none' };
  }
  if (criticality !== 'low' && criticality !== 'normal' && criticality !== 'high') {
    return { ok: false, error: 'criticality must be low, normal or high' };
  }
  const contract: ContractInput = {
    deliverable: deliverable.trim(),
    doneWhen: doneWhen.map((entry) => entry.trim()),
    dueAt,
    authority,
    scopeNotes: typeof scopeNotes === 'string' && scopeNotes.trim() ? scopeNotes : null,
    checkInEveryMinutes,
    verifier: verifier === 'none' ? 'none' : 'ceo',
    criticality,
  };
  // Escaped control characters can inflate the stored JSON well past the raw field lengths; the
  // reader would then treat the accepted contract as unreadable, so size the real snapshot here.
  if (JSON.stringify({ ...contract, revision: Number.MAX_SAFE_INTEGER }).length > MAX_CONTRACT_SNAPSHOT_CHARS) {
    return { ok: false, error: `contract is too large to store (max ${MAX_CONTRACT_SNAPSHOT_CHARS} characters serialized)` };
  }
  return { ok: true, contract };
}

/** Field names that differ between two contract revisions, for the audit trail. */
export function changedContractFields(
  previous: DelegationContract | null,
  next: ContractInput,
): string[] {
  const fields: string[] = [];
  const differs = (field: keyof ContractInput): boolean => {
    if (!previous) return true;
    return JSON.stringify(previous[field]) !== JSON.stringify(next[field]);
  };
  for (const field of ['deliverable', 'doneWhen', 'dueAt', 'authority', 'scopeNotes', 'checkInEveryMinutes', 'verifier', 'criticality'] as const) {
    if (differs(field)) fields.push(field);
  }
  return fields;
}

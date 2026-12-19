/**
 * #497: one validated native-poll payload shape shared by the Baileys
 * transport, the send ledger, API/MCP surfaces, automations and the
 * moderator. Validation enforces WhatsApp's poll caps before any network
 * call and returns field-level errors every surface can show verbatim.
 *
 * Vote integrity: a decrypted WhatsApp vote carries SHA-256 hashes of the
 * chosen option names, never indexes. Mapping a hash back to an option is
 * exact byte equality against the options this poll actually offered; an
 * unknown hash makes the whole vote invalid (fail-safe) instead of
 * fabricating a tally entry for an option nobody offered. The mapping
 * itself lives in poll-vote-crypto (server-only, node:crypto); this module
 * stays browser-safe because the dashboard imports it directly.
 */

export interface PollPayload {
  question: string;
  options: string[];
  /** How many options one voter may select (1 = single-choice). */
  selectableCount: number;
  /** Optional poll lifetime; votes after it closes are recorded as expired, never counted. */
  durationMs?: number;
}

export interface PollValidationError {
  field: string;
  message: string;
}

export type PollValidationResult =
  | { ok: true; value: PollPayload }
  | { ok: false; errors: PollValidationError[] };

/** WhatsApp native poll caps (pollCreationMessage). */
export const POLL_LIMITS = {
  questionMax: 255,
  optionMax: 100,
  minOptions: 2,
  maxOptions: 12,
  durationMinMs: 60_000,
  durationMaxMs: 30 * 24 * 60 * 60 * 1000,
} as const;

/** A poll with no explicit lifetime stays votable for 30 days, then expires. */
export const POLL_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** WhatsApp counts characters, not UTF-16 units; Arabic text and emoji must not overcount. */
const charCount = (value: string): number => Array.from(value).length;

const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** Validates and normalizes (trims) a poll payload from any surface. */
export function validatePollPayload(input: unknown): PollValidationResult {
  const errors: PollValidationError[] = [];
  const fail = (field: string, message: string) => errors.push({ field, message });
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'payload', message: 'must be an object with question and options' }] };
  }
  for (const key of Object.keys(input)) {
    if (!['question', 'options', 'selectableCount', 'durationMs'].includes(key)) {
      fail(key, 'unknown field');
    }
  }

  let question: string | undefined;
  if (typeof input.question !== 'string' || !input.question.trim()) {
    fail('question', 'must be a non-empty string');
  } else {
    question = input.question.trim();
    if (charCount(question) > POLL_LIMITS.questionMax) {
      fail('question', `must be at most ${POLL_LIMITS.questionMax} characters`);
      question = undefined;
    } else if (hasControlCharacter(question)) {
      fail('question', 'must not contain control characters');
      question = undefined;
    }
  }

  const options: string[] = [];
  const rawOptions = input.options;
  if (!Array.isArray(rawOptions) || rawOptions.length < POLL_LIMITS.minOptions || rawOptions.length > POLL_LIMITS.maxOptions) {
    fail('options', `must contain ${POLL_LIMITS.minOptions} to ${POLL_LIMITS.maxOptions} options`);
  } else {
    const seen = new Set<string>();
    rawOptions.forEach((entry, index) => {
      const field = `options[${index}]`;
      if (typeof entry !== 'string' || !entry.trim()) {
        fail(field, 'must be a non-empty string');
        return;
      }
      const option = entry.trim();
      if (charCount(option) > POLL_LIMITS.optionMax) {
        fail(field, `must be at most ${POLL_LIMITS.optionMax} characters`);
        return;
      }
      if (hasControlCharacter(option)) {
        fail(field, 'must not contain control characters');
        return;
      }
      // Duplicate names would make vote hashes ambiguous: two options with
      // the same name share one hash and could never be told apart.
      const key = option.toLowerCase();
      if (seen.has(key)) {
        fail(field, `duplicate option "${option}"`);
        return;
      }
      seen.add(key);
      options.push(option);
    });
  }

  let selectableCount = 1;
  if (input.selectableCount !== undefined) {
    if (typeof input.selectableCount !== 'number' || !Number.isSafeInteger(input.selectableCount) ||
        input.selectableCount < 1 || (options.length > 0 && input.selectableCount > options.length)) {
      fail('selectableCount', 'must be an integer between 1 and the number of options');
    } else {
      selectableCount = input.selectableCount;
    }
  }

  let durationMs: number | undefined;
  if (input.durationMs !== undefined) {
    if (typeof input.durationMs !== 'number' || !Number.isSafeInteger(input.durationMs) ||
        input.durationMs < POLL_LIMITS.durationMinMs || input.durationMs > POLL_LIMITS.durationMaxMs) {
      fail('durationMs', `must be an integer between ${POLL_LIMITS.durationMinMs} and ${POLL_LIMITS.durationMaxMs} milliseconds`);
    } else {
      durationMs = input.durationMs;
    }
  }

  if (errors.length > 0 || question === undefined || options.length !== (Array.isArray(rawOptions) ? rawOptions.length : -1)) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: { question, options, selectableCount, ...(durationMs !== undefined ? { durationMs } : {}) },
  };
}

export function isPollPayload(value: unknown): value is PollPayload {
  return validatePollPayload(value).ok;
}

/** Readable history rendering of a poll, used where native polls cannot render. */
export function renderPollSummary(payload: PollPayload): string {
  const lines = [`📊 ${payload.question}`];
  payload.options.forEach((option, index) => lines.push(`${index + 1}. ${option}`));
  return lines.join('\n');
}


export type PollState = 'open' | 'closed' | 'expired';

export interface PollOptionTally {
  index: number;
  name: string;
  votes: number;
  /** Voter JIDs behind the count, in vote order (owner-facing surfaces only). */
  voters: string[];
}

export interface PollResults {
  pollMessageId: string;
  chatId: string;
  question: string;
  options: PollOptionTally[];
  selectableCount: number;
  state: PollState;
  totalVoters: number;
  createdAt: number;
  expiresAt?: number;
  closedAt?: number;
  /** Votes that could not be decrypted or mapped; counted, never tallied. */
  undecryptableVotes: number;
  invalidVotes: number;
}

/** The poll snapshot a chat message carries for rendering (no secrets, ever). */
export interface PollSnapshot {
  question: string;
  options: string[];
  selectableCount: number;
  state: PollState;
  tallies: Array<{ index: number; name: string; votes: number }>;
  totalVoters: number;
  createdAt: number;
  expiresAt?: number;
  closedAt?: number;
}

export function toPollSnapshot(results: PollResults): PollSnapshot {
  return {
    question: results.question,
    options: results.options.map((option) => option.name),
    selectableCount: results.selectableCount,
    state: results.state,
    tallies: results.options.map((option) => ({ index: option.index, name: option.name, votes: option.votes })),
    totalVoters: results.totalVoters,
    createdAt: results.createdAt,
    ...(results.expiresAt !== undefined ? { expiresAt: results.expiresAt } : {}),
    ...(results.closedAt !== undefined ? { closedAt: results.closedAt } : {}),
  };
}

export type PollVoteStatus =
  | 'applied'
  | 'unchanged'
  | 'stale'
  | 'closed'
  | 'expired'
  | 'unknown_poll'
  | 'invalid';

/**
 * The deterministic intent a vote carries into automations and webhooks.
 * Only `applied` votes (a genuine new or changed selection on an open
 * poll) may drive deterministic actions; every other status is recorded
 * so the outcome stays auditable without firing anything.
 */
export interface PollVoteSelection {
  status: PollVoteStatus;
  pollMessageId: string;
  voterJid: string;
  selectedIndexes: number[];
  selectedOptions: string[];
  previousIndexes: number[];
  changed: boolean;
  totalVoters: number;
  /** Option tallies after this vote, for threshold evaluation. */
  tallies: Array<{ index: number; votes: number }>;
  /** Options whose tally crossed a threshold with this vote (before < n <= after). */
  crossedThresholds: Array<{ optionIndex: number; votes: number }>;
  votedAtMs: number;
}

/** Shape guard for persisted poll snapshots (message rows, API payloads). */
export function isPollSnapshot(value: unknown): value is PollSnapshot {
  if (!isRecord(value)) return false;
  return typeof value.question === 'string' && value.question.length > 0 &&
    Array.isArray(value.options) && value.options.every((option) => typeof option === 'string') &&
    typeof value.selectableCount === 'number' &&
    (value.state === 'open' || value.state === 'closed' || value.state === 'expired') &&
    Array.isArray(value.tallies) &&
    typeof value.totalVoters === 'number' &&
    typeof value.createdAt === 'number';
}

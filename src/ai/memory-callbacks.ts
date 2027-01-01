/**
 * #1040 item 10: capped, natural customer memory callbacks grounded strictly in
 * verified contact dossier facts. Escapes delimiter breakouts (FL-073), respects
 * per-turn frequency and length caps, and never fabricates missing facts.
 */
export interface VerifiedDossierFacts {
  readonly displayName?: string;
  readonly lastOrderRef?: string;
  readonly lastQuestionTopic?: string;
}

export interface MemoryCallbackInput {
  readonly facts: VerifiedDossierFacts;
  readonly turnsSinceLastCallback: number;
  readonly minCooldownTurns?: number;
  readonly maxCallbacks?: number;
  readonly maxChars?: number;
}

export interface MemoryCallbackResult {
  readonly callbacks: readonly string[];
  readonly promptHint: string;
}

const DEFAULT_MIN_COOLDOWN_TURNS = 3;
const DEFAULT_MAX_CALLBACKS = 1;
const DEFAULT_MAX_CHARS = 160;

function sanitizeFact(raw: string | undefined, maxLen: number, allowTruncate = true): string | undefined {
  if (!raw) return undefined;
  const escaped = raw.replaceAll('<', '').replaceAll('>', '').replaceAll('\n', ' ').replaceAll('\r', ' ').trim();
  if (!escaped) return undefined;
  if (escaped.length > maxLen) {
    return allowTruncate ? escaped.slice(0, maxLen).trim() : undefined;
  }
  return escaped;
}

export function buildCappedMemoryCallbacks(input: MemoryCallbackInput): MemoryCallbackResult {
  const cooldown = Math.max(1, Math.floor(input.minCooldownTurns ?? DEFAULT_MIN_COOLDOWN_TURNS));
  const maxCallbacks = Math.max(0, Math.floor(input.maxCallbacks ?? DEFAULT_MAX_CALLBACKS));
  const maxChars = Math.max(0, Math.floor(input.maxChars ?? DEFAULT_MAX_CHARS));
  if (maxCallbacks === 0 || maxChars === 0 || input.turnsSinceLastCallback < cooldown) {
    return { callbacks: [], promptHint: '' };
  }

  const candidates: string[] = [];
  const lastOrderRef = sanitizeFact(input.facts.lastOrderRef, 40, false);
  if (lastOrderRef) {
    candidates.push(`Previous verified order: ${lastOrderRef}`);
  }
  const lastQuestionTopic = sanitizeFact(input.facts.lastQuestionTopic, 60);
  if (lastQuestionTopic) {
    candidates.push(`Recent topic: ${lastQuestionTopic}`);
  }
  const displayName = sanitizeFact(input.facts.displayName, 40);
  if (displayName) {
    candidates.push(`Customer name: ${displayName}`);
  }

  const selected: string[] = [];
  let usedChars = 0;
  for (const line of candidates) {
    if (selected.length >= maxCallbacks) break;
    if (usedChars + line.length > maxChars) continue;
    selected.push(line);
    usedChars += line.length;
  }

  if (selected.length === 0) {
    return { callbacks: [], promptHint: '' };
  }

  return {
    callbacks: selected,
    promptHint: `Optional verified callback (use naturally at most once, never invent details): ${selected.join(' | ')}`,
  };
}

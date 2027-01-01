/**
 * #1040 item 9: detects repeated openers and sign-offs across the agent's recent
 * outbound messages in a chat so prompts or review passes can steer toward
 * natural phrasing without mutating verified commercial claims.
 * Single-pass tokenization only (FL-086).
 */
export interface RepetitionCheckResult {
  readonly repeatedOpener?: string;
  readonly repeatedSignOff?: string;
  readonly shouldSteer: boolean;
  readonly guidance: string;
}

const DEFAULT_RECENT_WINDOW = 5;
const EDGE_TOKENS = 3;
const MIN_MATCH_COUNT = 2;

function normalizeToken(token: string): string {
  return token
    .toLowerCase()
    .replaceAll(/[.,!?;:،؟؛()[\]«»"'`]/g, '')
    .trim();
}

function tokenize(text: string): string[] {
  const parts = text.split(/\s+/);
  const out: string[] = [];
  for (const part of parts) {
    const clean = normalizeToken(part);
    if (clean) out.push(clean);
  }
  return out;
}

function edgePhrase(tokens: readonly string[], mode: 'opener' | 'signoff'): string | undefined {
  if (tokens.length < EDGE_TOKENS) return undefined;
  const slice = mode === 'opener' ? tokens.slice(0, EDGE_TOKENS) : tokens.slice(tokens.length - EDGE_TOKENS);
  return slice.join(' ');
}

function findRepeated(phrases: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  let winner: string | undefined;
  let winnerCount = 0;
  for (const phrase of phrases) {
    const next = (counts.get(phrase) ?? 0) + 1;
    counts.set(phrase, next);
    if (next >= MIN_MATCH_COUNT && next > winnerCount) {
      winner = phrase;
      winnerCount = next;
    }
  }
  return winner;
}

export function detectRecentRepetition(
  recentOutboundTexts: readonly string[],
  windowSize: number = DEFAULT_RECENT_WINDOW,
): RepetitionCheckResult {
  const slice = recentOutboundTexts.slice(-Math.max(1, Math.floor(windowSize)));
  const openers: string[] = [];
  const signOffs: string[] = [];
  for (const text of slice) {
    const tokens = tokenize(text);
    const opener = edgePhrase(tokens, 'opener');
    const signOff = edgePhrase(tokens, 'signoff');
    if (opener) openers.push(opener);
    if (signOff) signOffs.push(signOff);
  }
  const repeatedOpener = findRepeated(openers);
  const repeatedSignOff = findRepeated(signOffs);
  if (!repeatedOpener && !repeatedSignOff) {
    return { shouldSteer: false, guidance: '' };
  }
  const instructions: string[] = [];
  if (repeatedOpener) {
    instructions.push(`Avoid repeating opener "${repeatedOpener}".`);
  }
  if (repeatedSignOff) {
    instructions.push(`Avoid repeating sign-off "${repeatedSignOff}".`);
  }
  instructions.push('Keep all verified prices, discounts, and SKUs unchanged.');
  return {
    repeatedOpener,
    repeatedSignOff,
    shouldSteer: true,
    guidance: instructions.join(' '),
  };
}

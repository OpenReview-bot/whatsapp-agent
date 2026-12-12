/**
 * Shared shapes for the dialect phrase packs behind the predictive lead and
 * churn scorer (#293). A pack lists phrases per cue; the weights that turn a
 * cue into signed evidence live in `./index.ts`, so every dialect is scored
 * the same way.
 */

export type LexiconDialect = 'eg' | 'gulf' | 'msa' | 'en';

export type IntentLabel = 'buy' | 'churn' | 'neutral';

export const INTENT_CUES = [
  'purchase_intent',
  'price_inquiry',
  'urgency',
  'evaluation',
  'assurance',
  'soft_exit',
  'deferral',
  'price_objection',
  'complaint',
  'trust_concern',
  'cancellation',
  'competitor'
] as const;

export type IntentCue = (typeof INTENT_CUES)[number];

/**
 * A phrase is written in its natural spelling; it is normalized the same way
 * as customer text. A token ending in `*` also matches longer words that
 * start with it (Arabic suffixes such as the object pronoun in "ابيه").
 * Arabic tokens also match with the article and, first in the phrase, with
 * attached "and/so/with/for" (سعر matches السعر, بالسعر); a token starting
 * with `=` matches only as written ("=غالي" keeps "يا الغالي", "dear", out).
 */
export interface DialectPack {
  readonly dialect: LexiconDialect;
  readonly phrases: Readonly<Partial<Record<IntentCue, readonly string[]>>>;
}

export interface IntentEvidence {
  readonly label: Exclude<IntentLabel, 'neutral'>;
  /** +1 supports the label, -1 counts against it. */
  readonly sign: 1 | -1;
  /** Always positive; `sign` carries the direction. */
  readonly weight: number;
  /** The matched words, normalized. */
  readonly phrase: string;
  readonly cue: IntentCue;
  readonly dialect: LexiconDialect;
}

export interface IntentThresholds {
  readonly buy: number;
  readonly churn: number;
}

/** Builds "want + verb" phrases, so a pack lists word families once. */
export function combine(firsts: readonly string[], seconds: readonly string[]): string[] {
  return firsts.flatMap((first) => seconds.map((second) => `${first} ${second}`));
}

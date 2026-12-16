/**
 * #334: what the customer's own writing says about how much to say back. This is a numeric profile of
 * the last few messages in one chat: no message text is kept, so nothing here can leak a conversation
 * into a store that was not meant to hold it.
 *
 * The numbers are the inputs to the turn budget in a later slice; on their own they measure the
 * customer, they do not decide anything.
 */
export interface CustomerStyleSample {
  text: string;
}

export interface CustomerStyle {
  /** Median words per message. */
  medianWords: number;
  /** Median messages per burst when the caller knows the bursts; null for a flat list. */
  messagesPerBurst: number | null;
  /** Emoji per message, as a rate. */
  emojiPerMessage: number;
  /** Share of word tokens written in Latin script: English terms, product names, Franco-Arabic. */
  latinTokenShare: number;
  /** How often a formality marker appears, per message (حضرتك، فندم، سيادتك، MSA connectives). */
  formalityPerMessage: number;
  /** Messages the profile was built from. */
  sampleSize: number;
}

/** How many customer messages the profile reads: enough to be stable, few enough to follow a change. */
export const CUSTOMER_STYLE_WINDOW = 8;

const EMOJI = /\p{Extended_Pictographic}/gu;
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;
const LATIN = /^[A-Za-z][A-Za-z0-9'’_-]*$/u;
const FORMALITY = /(?:حضرتك|فندم|سيادتك|من\s+فضلك|لو\s+سمحت|برجاء|please|kindly)/iu;

const EMPTY: CustomerStyle = {
  medianWords: 0,
  messagesPerBurst: null,
  emojiPerMessage: 0,
  latinTokenShare: 0,
  formalityPerMessage: 0,
  sampleSize: 0
};

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function words(text: string): string[] {
  return text.match(WORD) ?? [];
}

function emojiCount(text: string): number {
  return (text.match(EMOJI) ?? []).length;
}

/**
 * The profile over the customer's most recent messages, oldest first. Callers pass only the customer's
 * own messages: the agent's writing is what the profile is measured against, never part of it.
 *
 * `bursts` is optional and, when given, is the number of messages the customer sent in each burst; the
 * profile then also reports the median burst size, which the reply shape uses.
 */
export function buildCustomerStyleProfile(
  messages: readonly CustomerStyleSample[],
  bursts?: readonly number[]
): CustomerStyle {
  const recent = messages.slice(-CUSTOMER_STYLE_WINDOW);
  if (recent.length === 0) return EMPTY;

  const wordCounts = recent.map((message) => words(message.text).length);
  const tokens = recent.flatMap((message) => words(message.text));
  const latin = tokens.filter((token) => LATIN.test(token)).length;
  const emoji = recent.reduce((total, message) => total + emojiCount(message.text), 0);
  const formal = recent.filter((message) => FORMALITY.test(message.text)).length;

  return {
    medianWords: median(wordCounts),
    messagesPerBurst: bursts && bursts.length > 0 ? median(bursts) : null,
    emojiPerMessage: emoji / recent.length,
    latinTokenShare: tokens.length > 0 ? latin / tokens.length : 0,
    formalityPerMessage: formal / recent.length,
    sampleSize: recent.length
  };
}

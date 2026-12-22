/** #317: the intents the moderator prompt offers; policy rules may name only these (or '*'). */
export const MODERATOR_INTENTS = [
  'greeting', 'general_faq', 'casual_chat', 'financial_transaction', 'sensitive_inquiry', 'spam', 'other'
] as const;

export type ModeratorIntent = typeof MODERATOR_INTENTS[number];

export const isModeratorIntent = (value: unknown): value is ModeratorIntent =>
  MODERATOR_INTENTS.some((intent) => intent === value);

/** #333: closing turns answered in code; the model is not offered this intent. */
export const ACKNOWLEDGEMENT_INTENT = 'acknowledgement';

/** #418: a matched interactive tap; the selection id is the intent, never a model guess. */
export const INTERACTIVE_SELECTION_INTENT = 'interactive_selection';

/** #497: an applied poll vote; the decrypted selection is the intent, never a model guess. */
export const POLL_VOTE_INTENT = 'poll_vote';

/** #622: a deterministic "send location / share contact" request; the payload comes from settings. */
export const SHARE_REQUEST_INTENT = 'share_request';

/** #461: a booking request read by the deterministic booking lane; the model may only name a service id. */
export const BOOKING_REQUEST_INTENT = 'booking_request';

/**
 * Intents assigned by the system, never offered to the model: the
 * acknowledgement lane (#333), a matched interactive tap (#418), an
 * applied poll vote (#497), a deterministic share request (#622) and the
 * booking lane (#461).
 */
export const SYSTEM_INTENTS: readonly string[] = [ACKNOWLEDGEMENT_INTENT, INTERACTIVE_SELECTION_INTENT, POLL_VOTE_INTENT, SHARE_REQUEST_INTENT, BOOKING_REQUEST_INTENT];

/** Intents a policy rule may name: every offered intent, system intents, or '*' for all of them. */
export const POLICY_RULE_INTENTS: readonly string[] = [...MODERATOR_INTENTS, ...SYSTEM_INTENTS, '*'];

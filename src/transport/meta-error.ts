/**
 * #413: turn a Meta Graph API failure into something an operator can act on,
 * and parse the phone-number health signals (quality rating, messaging tier).
 *
 * Meta's error envelope is precise but terse: a bare HTTP status cannot tell
 * a bad token from a paused template from an exhausted messaging tier. This
 * module maps `code` / `error_subcode` onto a plain summary, the settings
 * field to check, and a classification the send paths, `doctor`, and the
 * status surface share: retryable (back off and try again), fix_config
 * (retrying unchanged fails the same way), recipient (this customer/message
 * cannot be reached), or meta_side (Meta's fault or unknown). The raw code,
 * subcode and `fbtrace_id` ride along so an operator can quote them to Meta
 * support.
 *
 * Pure — no I/O, no env. Error codes:
 * https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
 * Inspired by ArnasDon/wacrm `src/lib/whatsapp/meta-error-explain.ts` and
 * `phone-health.ts` (daily inspiration program, 2026-12-15).
 */

/** What the caller should do with this failure. */
export type MetaErrorClassification = 'retryable' | 'fix_config' | 'recipient' | 'meta_side';

/** The settings field (or external place) the operator should look at. */
export type MetaErrorField = 'access_token' | 'phone_number_id' | 'waba_id' | 'template' | 'meta_account' | null;

/**
 * Bounded, scrubbed envelope fields. The raw provider message is never
 * carried: it can echo tokens, URLs and customer data.
 */
export interface MetaErrorInfo {
  httpStatus: number;
  code?: number;
  subcode?: number;
  fbtraceId?: string;
  /** Scrubbed `error_data.details`: control characters dropped, digit and token-like runs redacted, capped. */
  details?: string;
}

export interface MetaErrorExplanation extends MetaErrorInfo {
  classification: MetaErrorClassification;
  retryable: boolean;
  field: MetaErrorField;
  /** Actionable, operator-facing text generated from the code mapping — never the raw provider message. */
  summary: string;
  /** The one next step for the operator, consistent across CLI/API/UI. */
  nextAction: MetaNextAction;
  /**
   * Whether this failure proves Meta did not accept the message ('rejected':
   * Meta answered with an error, so nothing was created), cannot prove it
   * ('ambiguous': no usable answer — the message may exist), or is not about
   * message acceptance at all ('not_applicable': reads, delivery receipts).
   * Only 'rejected' may ever drive an automatic resend.
   */
  acceptance: 'rejected' | 'ambiguous' | 'not_applicable';
}

/** The operator's next step for a Meta failure. */
export type MetaNextAction =
  | 'wait_and_retry'
  | 'fix_configuration'
  | 'fix_recipient'
  | 'check_template'
  | 'contact_meta_support'
  | 'verify_before_resending';

const NEXT_ACTION_TEXT: Record<MetaNextAction, string> = {
  wait_and_retry: 'Wait, then retry — nothing needs changing first.',
  fix_configuration: 'Fix the Meta configuration named above, then retry.',
  fix_recipient: 'Fix or replace the recipient, then retry.',
  check_template: 'Check the template in WhatsApp Manager, then retry.',
  contact_meta_support: 'Quote the code and trace id to Meta support.',
  verify_before_resending: 'Verify in WhatsApp Manager whether the message was sent before resending — resending blindly can duplicate it.'
};

/** One-line operator guidance for a next action, shared by CLI, API and UI. */
export function metaNextActionText(action: MetaNextAction): string {
  return NEXT_ACTION_TEXT[action];
}

export type MetaQualityRating = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

export type MetaMessagingLimit =
  | { kind: 'tier'; perDay: number }
  | { kind: 'unlimited' };

export interface MetaPhoneHealth {
  qualityRating: MetaQualityRating;
  messagingLimit: MetaMessagingLimit | null;
  displayPhoneNumber?: string;
  /**
   * How the tier signal resolved: Meta reported it, Meta did not report it for
   * this number, or the lookup itself failed. A failed lookup is never
   * presented as a merely unknown tier.
   */
  messagingLimitState: 'reported' | 'not_reported' | 'unavailable';
  /** The classified tier-lookup failure, present only when messagingLimitState is 'unavailable'. */
  messagingLimitUnavailable?: {
    classification: MetaErrorClassification;
    summary: string;
    nextAction: MetaNextAction;
    code?: number;
    fbtraceId?: string;
  };
}

const MAX_DETAILS_LENGTH = 200;
const MAX_ERROR_BODY_LENGTH = 65_536;
const FBTRACE_ID = /^[A-Za-z0-9+/=_-]{1,128}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

function boundedCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 999_999
    ? value
    : undefined;
}

/** Details are operator diagnostics, not a data channel: redact anything phone- or token-shaped. */
function scrubDetails(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : ch;
  }).join('')
    .replace(/[A-Za-z0-9_-]{32,}/g, '…')
    .replace(/(?:\+?\s*\(?\d[\d\s().-]{6,}\d)/g, (match) =>
      match.replace(/\D/g, '').length >= 7 ? '…' : match)
    .replace(/\d{7,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DETAILS_LENGTH);
  return cleaned ? cleaned : undefined;
}

/** Extract only the bounded, scrubbed envelope fields from a parsed Graph error body. */
export function parseMetaErrorEnvelope(body: unknown, httpStatus: number): MetaErrorInfo {
  const error = isRecord(body) ? body.error : undefined;
  if (!isRecord(error)) return { httpStatus };
  const code = boundedCode(error.code);
  const subcode = boundedCode(error.error_subcode);
  const fbtraceId = typeof error.fbtrace_id === 'string' && FBTRACE_ID.test(error.fbtrace_id)
    ? error.fbtrace_id
    : undefined;
  const details = scrubDetails(isRecord(error.error_data) ? error.error_data.details : undefined);
  return {
    httpStatus,
    ...(code !== undefined ? { code } : {}),
    ...(subcode !== undefined ? { subcode } : {}),
    ...(fbtraceId ? { fbtraceId } : {}),
    ...(details ? { details } : {})
  };
}

/** Parse a raw (possibly malformed or oversized) error body into an explanation. */
export function explainMetaHttpFailure(httpStatus: number, bodyText?: string): MetaErrorExplanation {
  let parsed: unknown;
  if (typeof bodyText === 'string' && bodyText.length <= MAX_ERROR_BODY_LENGTH) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = undefined;
    }
  }
  return explainMetaError(parseMetaErrorEnvelope(parsed, httpStatus));
}

const TOKEN_HINT =
  'Generate a permanent token in Meta Business Settings → System Users → Generate token, ' +
  'with the whatsapp_business_management and whatsapp_business_messaging permissions, ' +
  'and set it as META_CLOUD_ACCESS_TOKEN.';

const PERMISSION_HINT =
  'The token\'s System User needs the whatsapp_business_management and whatsapp_business_messaging ' +
  'permissions AND must be assigned to this WhatsApp Business Account ' +
  '(Business Settings → System Users → Add assets → WhatsApp accounts). Then generate a new token.';

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80007, 130429, 131048, 131056]);
const TEMPORARY_CODES = new Set([1, 2, 131000, 131016, 133004, 133016, 131053, 130472, 131057]);

const TEMPLATE_SUMMARIES: Record<number, string> = {
  132000: 'The template parameter count does not match the approved template. Check the variables sent with this template.',
  132001: 'The template does not exist or is not approved for this language. Check the template name, language and approval state in WhatsApp Manager.',
  132005: 'The filled template text is too long for Meta\'s limits. Shorten the variable values.',
  132007: 'The template content violates Meta\'s format policy. Review the template in WhatsApp Manager.',
  132012: 'A template parameter value has the wrong format. Check the variables sent with this template.',
  132015: 'The template is paused by Meta (usually for quality feedback). Check its status in WhatsApp Manager and use a different template until it resumes.',
  132016: 'The template is disabled by Meta. Check its status in WhatsApp Manager and use a different template.'
};

const RECIPIENT_SUMMARIES: Record<number, string> = {
  131021: 'The recipient is not a valid WhatsApp user. Verify the phone number; retrying the same number will fail again.',
  131026: 'The message is undeliverable to this recipient (number not on WhatsApp, blocked, or unreachable). Retrying the same recipient will fail again.',
  131047: 'The 24-hour customer service window has closed for this recipient. Send an approved template message to re-engage.',
  131051: 'Meta does not support this message type for the recipient. Send a supported type instead.'
};

/** Classify a parsed Meta error and explain it in operator terms. */
export function explainMetaError(info: MetaErrorInfo): MetaErrorExplanation {
  const { httpStatus, code, subcode, fbtraceId } = info;
  const build = (
    classification: MetaErrorClassification,
    field: MetaErrorField,
    summary: string
  ): MetaErrorExplanation => ({
    ...info,
    classification,
    retryable: classification === 'retryable',
    field,
    summary,
    nextAction: field === 'template'
      ? 'check_template'
      : classification === 'retryable'
        ? 'wait_and_retry'
        : classification === 'fix_config'
          ? 'fix_configuration'
          : classification === 'recipient'
            ? 'fix_recipient'
            : 'contact_meta_support',
    // A parsed error envelope, or a refusal status (400/401/403/404/429),
    // proves Meta created no message. A bare 5xx or no answer at all does not.
    acceptance: code !== undefined || [400, 401, 403, 404, 429].includes(httpStatus)
      ? 'rejected'
      : 'ambiguous'
  });

  if (code === undefined && httpStatus === 0) {
    return build('retryable', null,
      'Could not reach the Meta Graph API. Check outbound access to graph.facebook.com and try again.');
  }

  // Access token.
  if (code === 190) {
    const why = subcode === 463
      ? 'The access token has expired.'
      : subcode === 460 || subcode === 467
        ? 'The access token has been invalidated (password change, revoked session, or token reset).'
        : 'Meta rejected the access token as invalid.';
    return build('fix_config', 'access_token',
      `${why} Temporary tokens from the API Setup page expire after 24 hours. ${TOKEN_HINT}`);
  }

  // Permissions.
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299) || code === 131005) {
    return build('fix_config', 'access_token',
      `The access token is not allowed to perform this action. ${PERMISSION_HINT}`);
  }

  // Wrong or foreign object IDs.
  if (code === 33 || (code === 100 && subcode === 33)) {
    return build('fix_config', 'phone_number_id',
      'Meta cannot find the configured Phone Number ID, or the business that owns the access token does not own it. ' +
      'Copy META_CLOUD_PHONE_NUMBER_ID exactly from Meta → WhatsApp → API Setup and check the token was generated inside the same Business portfolio.');
  }
  if (code === 133005 || code === 133006) {
    return build('fix_config', 'phone_number_id',
      'Two-step verification for this phone number is not set up correctly. Set or reset the two-step verification PIN in WhatsApp Manager, then retry.');
  }
  if (code === 133010) {
    return build('fix_config', 'phone_number_id',
      'This phone number is not registered with the WhatsApp Cloud API yet. Register it in WhatsApp Manager (with its two-step verification PIN), then retry.');
  }

  // Template state and parameters.
  if (code !== undefined && code >= 132000 && code <= 132099) {
    return build('fix_config', 'template',
      TEMPLATE_SUMMARIES[code] ?? 'Meta rejected this template message. Check the template\'s approval state and variables in WhatsApp Manager.');
  }

  // Account state the operator must resolve in Meta's own surfaces.
  if (code === 131031) {
    return build('fix_config', 'meta_account',
      'Meta has restricted or locked this WhatsApp Business Account. Open Meta Business Manager → Account quality (or WhatsApp Manager → Overview) to see the restriction and appeal it.');
  }
  if (code === 368) {
    return build('fix_config', 'meta_account',
      'Meta has temporarily blocked this account for a policy violation. Review the notice in Meta Business Manager → Account quality; the block lifts on its own or after an appeal.');
  }
  if (code === 131037) {
    return build('fix_config', 'meta_account',
      'The phone number\'s display name needs Meta approval before it can send. Complete display-name approval in WhatsApp Manager.');
  }
  if (code === 131042) {
    return build('fix_config', 'meta_account',
      'Meta reports a business eligibility or payment issue for this account. Check the payment method and account quality in Meta Business Manager.');
  }

  // Request parameters.
  if (code === 131008) {
    return build('fix_config', null, 'A required parameter is missing from the request. This is a sender-side bug or misconfiguration; retrying unchanged will fail again.');
  }
  if (code === 131009 || code === 100) {
    return build('fix_config', null, 'Meta rejected a request parameter as invalid. Check the configured IDs and the message parameters; retrying unchanged will fail again.');
  }
  if (code === 131052) {
    return build('fix_config', null, 'Meta could not download the media for this message. Check that the media URL is publicly reachable over HTTPS.');
  }

  // Recipient-side failures.
  if (code !== undefined && RECIPIENT_SUMMARIES[code]) {
    return build('recipient', null, RECIPIENT_SUMMARIES[code]);
  }

  // Throttling and transient failures.
  if (code !== undefined && RATE_LIMIT_CODES.has(code)) {
    return build('retryable', null,
      'Meta is rate-limiting this app or WhatsApp Business Account right now. Nothing needs changing — back off and retry.');
  }
  if (code === 131049) {
    return build('retryable', null,
      'Meta\'s healthy-ecosystem engagement limit is holding this marketing message. Retry later, and watch the phone quality rating: low quality tightens this limit.');
  }
  if (code !== undefined && TEMPORARY_CODES.has(code)) {
    return build('retryable', null,
      `Meta returned a temporary error (code ${code}). Retry shortly; if it keeps happening, check metastatus.com and quote the trace id to Meta support.`);
  }

  // Fallbacks: HTTP status first, then an honest unknown.
  if (httpStatus === 429 || httpStatus >= 500) {
    return build('retryable', null,
      `Meta returned HTTP ${httpStatus}, a transient failure. Retry shortly; if it keeps happening, check metastatus.com and quote the trace id to Meta support.`);
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return build('fix_config', 'access_token',
      `Meta rejected the request with HTTP ${httpStatus}. Check the access token and its permissions. ${TOKEN_HINT}`);
  }
  const codeText = code !== undefined ? ` (code ${code}${subcode !== undefined ? `/${subcode}` : ''})` : '';
  const traceText = fbtraceId ? ` Trace id ${fbtraceId}.` : '';
  return build('meta_side', null,
    `Meta returned an unclassified error${codeText}.${traceText} Quote the code and trace id to Meta support if it persists.`);
}

export function parseQualityRating(raw: unknown): MetaQualityRating {
  const value = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return value === 'GREEN' || value === 'YELLOW' || value === 'RED' ? value : 'UNKNOWN';
}

export function parseMessagingLimit(raw: unknown): MetaMessagingLimit | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase();
  if (value === 'UNLIMITED' || value === 'TIER_UNLIMITED') return { kind: 'unlimited' };
  const match = /^TIER_(\d+)(K)?$/.exec(value);
  if (!match) return null;
  const perDay = Number(match[1]) * (match[2] ? 1000 : 1);
  return Number.isSafeInteger(perDay) && perDay > 0 ? { kind: 'tier', perDay } : null;
}

/** Combine the quality/display body and the messaging-limit outcome into one health signal. */
export function parsePhoneHealth(body: unknown, limitBody?: unknown, limitError?: MetaErrorExplanation): MetaPhoneHealth {
  const health = isRecord(body) ? body : {};
  const limit = isRecord(limitBody) ? limitBody : health;
  const displayPhoneNumber = typeof health.display_phone_number === 'string' && health.display_phone_number.trim()
    ? health.display_phone_number.slice(0, 32)
    : undefined;
  const messagingLimit = parseMessagingLimit(limit.whatsapp_business_manager_messaging_limit);
  return {
    qualityRating: parseQualityRating(health.quality_rating),
    messagingLimit,
    messagingLimitState: limitError ? 'unavailable' : messagingLimit ? 'reported' : 'not_reported',
    ...(limitError ? {
      messagingLimitUnavailable: {
        classification: limitError.classification,
        summary: limitError.summary,
        nextAction: limitError.nextAction,
        ...(limitError.code !== undefined ? { code: limitError.code } : {}),
        ...(limitError.fbtraceId ? { fbtraceId: limitError.fbtraceId } : {})
      }
    } : {}),
    ...(displayPhoneNumber ? { displayPhoneNumber } : {})
  };
}

export function formatMessagingLimit(limit: MetaMessagingLimit | null): string {
  if (!limit) return 'unknown tier';
  return limit.kind === 'unlimited' ? 'unlimited' : `${limit.perDay.toLocaleString('en-US')}/day`;
}


/**
 * The send was issued but Meta's answer cannot prove acceptance or rejection
 * (network failure, unreadable body, missing message id). The message may
 * exist: callers must hold it as uncertain and never resend automatically.
 */
export function ambiguousAcceptanceExplanation(httpStatus: number): MetaErrorExplanation {
  return {
    httpStatus,
    classification: 'meta_side',
    retryable: false,
    field: null,
    summary: 'Meta Cloud API acceptance could not be confirmed: the request was issued but no usable answer came back, so the message may already have been sent.',
    nextAction: 'verify_before_resending',
    acceptance: 'ambiguous'
  };
}

export type MetaRetryContext = 'send' | 'pre_send' | 'read';
export interface MetaRetryDecision {
  action: 'retry' | 'fail_fast' | 'hold_uncertain';
  reason: string;
}

/**
 * Decide what a caller may do after a Meta failure, from the classified
 * explanation alone. Duplicate-send safety is structural here: a 'send'
 * failure retries only when Meta provably rejected the message, permanent
 * rejections fail fast instead of burning attempts, and anything ambiguous
 * holds as uncertain. 'pre_send' failures (media upload, local validation)
 * are proven not sent by construction, so only permanence decides. 'read'
 * failures (health/media GETs) are idempotent: retry unless permanent.
 * Retries stay bounded by each caller's existing attempt cap and backoff.
 */
export function metaRetryDecision(explanation: MetaErrorExplanation, context: MetaRetryContext): MetaRetryDecision {
  const permanent = explanation.classification === 'fix_config' || explanation.classification === 'recipient';
  if (context === 'send' && explanation.acceptance !== 'rejected') {
    return { action: 'hold_uncertain', reason: 'Meta acceptance is unproven; resending could duplicate the message.' };
  }
  if (permanent) {
    return { action: 'fail_fast', reason: `Permanent ${explanation.classification} failure; retrying unchanged will fail the same way.` };
  }
  return { action: 'retry', reason: explanation.classification === 'retryable'
    ? 'Meta rejected the request as transient; a bounded retry is safe.'
    : 'Meta provably did not accept the message; a bounded retry is safe.' };
}

/**
 * Explain the `errors` array of a failed-delivery status webhook. Only the
 * bounded code and scrubbed details are read; the provider title/message
 * text is never carried. Returns undefined when no usable code is present.
 */
export function explainMetaStatusErrors(errors: unknown): MetaErrorExplanation | undefined {
  if (!Array.isArray(errors)) return undefined;
  for (const entry of errors) {
    if (!isRecord(entry)) continue;
    const code = boundedCode(entry.code);
    if (code === undefined) continue;
    const details = scrubDetails(isRecord(entry.error_data) ? entry.error_data.details : undefined);
    return {
      ...explainMetaError({ httpStatus: 0, code, ...(details ? { details } : {}) }),
      acceptance: 'not_applicable'
    };
  }
  return undefined;
}

export interface MetaHealthTransition {
  kind: 'quality_degraded' | 'quality_improved' | 'quality_unknown' | 'tier_changed'
    | 'tier_unavailable' | 'tier_recovered' | 'became_unavailable' | 'recovered';
  severity: 'info' | 'warn' | 'critical';
  summary: string;
}

const QUALITY_RANK: Record<MetaQualityRating, number> = { GREEN: 3, YELLOW: 2, RED: 1, UNKNOWN: 0 };

function tierPerDay(limit: MetaMessagingLimit | null): number {
  if (!limit) return 0;
  return limit.kind === 'unlimited' ? Number.POSITIVE_INFINITY : limit.perDay;
}

/**
 * Diff two phone-health observations into operator-meaningful transitions.
 * `prev` undefined means no successful observation yet; `next` 'unavailable'
 * means the health lookup itself failed. Pure: callers own alerting.
 */
export function diffPhoneHealth(
  prev: MetaPhoneHealth | undefined,
  next: MetaPhoneHealth | 'unavailable'
): MetaHealthTransition[] {
  if (next === 'unavailable') {
    return prev
      ? [{ kind: 'became_unavailable', severity: 'warn', summary: 'Meta phone health lookup started failing; the last known quality and tier may be stale.' }]
      : [];
  }
  if (!prev) {
    return [{ kind: 'recovered', severity: 'info', summary: `Meta phone health is readable again: quality ${next.qualityRating}, tier ${formatMessagingLimit(next.messagingLimit)}.` }];
  }
  const transitions: MetaHealthTransition[] = [];
  if (next.qualityRating === 'UNKNOWN' && prev.qualityRating !== 'UNKNOWN') {
    transitions.push({ kind: 'quality_unknown', severity: 'warn', summary: `Meta stopped reporting a quality rating (was ${prev.qualityRating}); treat sending headroom as unknown.` });
  } else if (QUALITY_RANK[next.qualityRating] < QUALITY_RANK[prev.qualityRating]) {
    transitions.push({
      kind: 'quality_degraded',
      severity: next.qualityRating === 'RED' ? 'critical' : 'warn',
      summary: `Meta phone quality degraded ${prev.qualityRating} -> ${next.qualityRating}; Meta tightens sending at lower quality.`
    });
  } else if (QUALITY_RANK[next.qualityRating] > QUALITY_RANK[prev.qualityRating]) {
    transitions.push({ kind: 'quality_improved', severity: 'info', summary: `Meta phone quality improved ${prev.qualityRating} -> ${next.qualityRating}.` });
  }
  if (next.messagingLimitState === 'unavailable' && prev.messagingLimitState !== 'unavailable') {
    transitions.push({ kind: 'tier_unavailable', severity: 'warn', summary: 'The messaging-tier lookup started failing; the tier is unknown, not unchanged.' });
  } else if (next.messagingLimitState !== 'unavailable' && prev.messagingLimitState === 'unavailable') {
    transitions.push({ kind: 'tier_recovered', severity: 'info', summary: `The messaging-tier lookup recovered: tier ${formatMessagingLimit(next.messagingLimit)}.` });
  } else if (next.messagingLimitState === 'reported' && prev.messagingLimitState === 'reported'
    && tierPerDay(next.messagingLimit) !== tierPerDay(prev.messagingLimit)) {
    const decreased = tierPerDay(next.messagingLimit) < tierPerDay(prev.messagingLimit);
    transitions.push({
      kind: 'tier_changed',
      severity: decreased ? 'warn' : 'info',
      summary: `Meta messaging tier ${decreased ? 'dropped' : 'rose'} ${formatMessagingLimit(prev.messagingLimit)} -> ${formatMessagingLimit(next.messagingLimit)}.`
    });
  }
  return transitions;
}

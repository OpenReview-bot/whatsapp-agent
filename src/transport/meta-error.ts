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
}

export type MetaQualityRating = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

export type MetaMessagingLimit =
  | { kind: 'tier'; perDay: number }
  | { kind: 'unlimited' };

export interface MetaPhoneHealth {
  qualityRating: MetaQualityRating;
  messagingLimit: MetaMessagingLimit | null;
  displayPhoneNumber?: string;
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
const TEMPORARY_CODES = new Set([1, 2, 131000, 131016, 133004, 133016, 131053]);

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
  131051: 'Meta does not support this message type for the recipient. Send a supported type instead.',
  131052: 'Meta could not download the media for this message. Check that the media URL is publicly reachable over HTTPS.'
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
    summary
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
  if (value.includes('UNLIMITED')) return { kind: 'unlimited' };
  const match = /^TIER_(\d+)(K)?$/.exec(value);
  if (!match) return null;
  const perDay = Number(match[1]) * (match[2] ? 1000 : 1);
  return Number.isSafeInteger(perDay) && perDay > 0 ? { kind: 'tier', perDay } : null;
}

/** Combine the quality/display body and the (best-effort) messaging-limit body into one health signal. */
export function parsePhoneHealth(body: unknown, limitBody?: unknown): MetaPhoneHealth {
  const health = isRecord(body) ? body : {};
  const limit = isRecord(limitBody) ? limitBody : health;
  const displayPhoneNumber = typeof health.display_phone_number === 'string' && health.display_phone_number.trim()
    ? health.display_phone_number.slice(0, 32)
    : undefined;
  return {
    qualityRating: parseQualityRating(health.quality_rating),
    messagingLimit: parseMessagingLimit(limit.whatsapp_business_manager_messaging_limit),
    ...(displayPhoneNumber ? { displayPhoneNumber } : {})
  };
}

export function formatMessagingLimit(limit: MetaMessagingLimit | null): string {
  if (!limit) return 'unknown tier';
  return limit.kind === 'unlimited' ? 'unlimited' : `${limit.perDay.toLocaleString('en-US')}/day`;
}

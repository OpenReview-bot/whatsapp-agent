import { scrubCredentials } from '../domain/credential-scrubber';
import { isRecord } from '../domain/sqlite-values';
import { describeErrorDetail, logEvent } from './safe-log';

export const AUDIT_RESOURCE_TYPES = [
  'persona',
  'policy',
  'automation',
  'quick_reply',
  'template',
  'settings',
] as const;

export type AuditResourceType = (typeof AUDIT_RESOURCE_TYPES)[number];

export const AUDIT_ACTIONS = ['create', 'update', 'delete', 'sync'] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditFieldDiff {
  readonly field: string;
  readonly from: unknown;
  readonly to: unknown;
}

export interface AuditEntry {
  readonly id: string;
  readonly createdAt: number;
  readonly actor: string;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly action: AuditAction;
  readonly diffs: readonly AuditFieldDiff[];
  readonly summary?: string;
}

export interface RecordAuditInput {
  readonly actor?: string;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly action: AuditAction;
  readonly before: unknown;
  readonly after: unknown;
  readonly summary?: string;
}

export interface AuditRecorder {
  record(input: RecordAuditInput): AuditEntry | null;
}

const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING_CHARS = 2000;
const MAX_ACTOR_CHARS = 64;
const MAX_SUMMARY_CHARS = 160;
const MAX_RESOURCE_ID_CHARS = 200;

/**
 * Keys that must never enter an audit diff at any nesting depth (secrets,
 * credentials, customer text, and phone/chat identifiers). Normalized by
 * lowercasing and stripping non-alphanumerics before lookup.
 */
const REDACTION_SKIP_KEYS = new Set([
  'secret',
  'secrets',
  'token',
  'apitoken',
  'accesstoken',
  'refreshtoken',
  'bearer',
  'password',
  'passwd',
  'apikey',
  'authorization',
  'auth',
  'credential',
  'credentials',
  'privatekey',
  'webhooksecret',
  'signingsecret',
  'cookie',
  'otp',
  'phone',
  'phonenumber',
  'phoneprefix',
  'phones',
  'ceophone',
  'recipientphone',
  'contactphone',
  'mobile',
  'chatid',
  'jid',
  'callerjid',
  'whatsappid',
  'vcard',
  'customertext',
  'messagetext',
  'fusedtext',
  'rawtext',
  'inboundtext',
  'rawbody',
  'quoted',
  'quotedmessage',
  'caption',
  'transcription',
  'sendername',
  'bodytext',
]);

/**
 * Per-resource allowlist of auditable top-level fields. Anything outside this
 * map is dropped before diffing, so newly added sensitive fields can never
 * leak into the audit trail by accident.
 */
export const AUDIT_ALLOWLISTS: Readonly<Record<AuditResourceType, ReadonlySet<string>>> = {
  persona: new Set([
    'name', 'language', 'tone', 'systemPrompt', 'rules', 'model', 'temperature',
    'minConfidence', 'calibratedGateIntents', 'calibratedGateTargetErrorRate',
    'simulateTypingDelay', 'minTypingDelayMs', 'maxTypingDelayMs', 'voiceName', 'voiceReplyMode', 'voiceSummaryMaxChars',
    'disclosure', 'reactions', 'acknowledgements', 'knowledgeMode',
    'consultBeforeReply', 'claimGate', 'registerCheck', 'charsPerSecond',
    'maxReplyLatencyMs', 'readReceipts', 'readReceiptsTiming', 'cancelOnNewMessage',
    'callAutoReject', 'callFallbackText', 'callFallbackCooldownMinutes', 'callFallbackMode', 'callFallbackVoiceText', 'catalogLink',
    'linkPreviews', 'flywheelEnabled', 'flywheelSamplingRate',
    'flywheelMaxJudgeCallsPerRun', 'flywheelMaxJudgeCallsPerDay',
    'whatsappVerificationEnabled', 'whatsappVerificationPositiveTtlDays',
    'whatsappVerificationNegativeTtlDays', 'replyDelayMinSeconds',
    'replyDelayMaxSeconds', 'replyDelayShaping', 'presendSelfReviewEnabled', 'presenceAwareTurnTaking', 'presenceMode',
    'outboundGateEnabled', 'outboundWarmupEnabled', 'outboundAllowColdOutreach',
    'outboundAutoPauseEnabled', 'outboundPerMinute', 'outboundPerHour',
    'outboundPerDay', 'outboundWarmupDays', 'outboundWarmupStartPercent',
    'outboundLowReplyRatePercent', 'outboundOptOutSpikeThreshold',
    'outboundDisconnectThreshold', 'outboundLowReplyMinSample',
  ]),
  policy: new Set([
    'version', 'defaultAction', 'minConfidence', 'rules',
  ]),
  automation: new Set([
    'name', 'enabled', 'priority', 'trigger', 'actions',
  ]),
  quick_reply: new Set([
    'title', 'shortcut', 'category', 'contentText',
  ]),
  template: new Set([
    'name', 'language', 'status', 'providerStatus', 'category',
    'qualityScore', 'rejectedReason', 'bodyVariableCount',
    'headerFormat', 'headerVariableCount', 'missingSince',
  ]),
  settings: new Set([
    // CEO executive settings (ceoPhone and messageTemplates omitted)
    'executionMode', 'autoFollowUpEnabled', 'quietStartHour', 'quietEndHour',
    'nudgeIntervalsMinutes', 'digestTimes', 'timeZone', 'messageLocale',
    'notifyPolicy', 'mediationMinWaitMinutes', 'mediationAskPeer',
    'claimAutoAcceptHours', 'claimStaleRemindHours', 'claimStaleEscalateHours',
    'claimStaleParkHours',
    // Chatwoot bridge settings (secrets are env-only and never allowed)
    'enabled', 'baseUrl', 'accountId', 'inboxId', 'defaultAgentId', 'agentMap',
    'mediaMirror', 'labelsSync', 'assignmentSync', 'statusSync',
    'groupMirror', 'lidMirror', 'snoozeSync',
    // Sales pipeline settings
    'stageProbabilities', 'coolingDays', 'probabilitySource',
    'calibrationWindowDays', 'calibrationSampleFloor', 'monthlyGoalCents',
    'monthlyGoalCurrency', 'quoteValidityDays', 'stageChecklists',
    'radarAlerts',
    // Attribution settings
    'stageEvents', 'windowsDays', 'sendersEnabled', 'agentOriginEnabled',
    // Group settings
    'announce', 'restrict', 'memberAddMode', 'joinApprovalMode', 'ephemeralDuration',
  ]),
};

export function isAuditResourceType(value: unknown): value is AuditResourceType {
  return typeof value === 'string' && AUDIT_RESOURCE_TYPES.some((item) => item === value);
}

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === 'string' && AUDIT_ACTIONS.some((item) => item === value);
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSkippedKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (REDACTION_SKIP_KEYS.has(normalized)) return true;
  return normalized.includes('secret')
    || normalized.includes('token')
    || normalized.includes('password')
    || normalized.includes('apikey')
    || normalized.includes('credential')
    || normalized.includes('customertext');
}

function sanitizeString(value: string): string {
  let clean = scrubCredentials(value);
  clean = clean
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/g, '$1[redacted]@')
    .replace(/\b(token|password|passwd|secret|api[_-]?key|authorization|credential)(=|:)\S+/gi, '$1=[redacted]')
    .replace(/\+?\d[\d\s\-()]{6,}\d/g, '[redacted-phone]');
  if (clean.length > MAX_STRING_CHARS) {
    return `${clean.slice(0, MAX_STRING_CHARS)}…[truncated]`;
  }
  return clean;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return sanitizeString(value);
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1));
  }
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isSkippedKey(key) || entry === undefined) continue;
    const sanitized = sanitizeValue(entry, depth + 1);
    if (sanitized !== undefined) out[key] = sanitized;
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function extractAllowlisted(resourceType: AuditResourceType, input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  const allowlist = AUDIT_ALLOWLISTS[resourceType];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!allowlist.has(key) || isSkippedKey(key) || value === undefined) continue;
    const sanitized = sanitizeValue(value, 0);
    if (sanitized !== undefined) out[key] = sanitized;
  }
  return out;
}

/**
 * Computes sanitized, allowlist-filtered field diffs between `before` and `after`.
 * Returns an empty array for no-op updates or when only disallowed fields changed.
 */
export function computeAuditDiff(
  resourceType: AuditResourceType,
  action: AuditAction,
  before: unknown,
  after: unknown,
): AuditFieldDiff[] {
  const prev = action === 'create' ? {} : extractAllowlisted(resourceType, before);
  const next = action === 'delete' ? {} : extractAllowlisted(resourceType, after);
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  const diffs: AuditFieldDiff[] = [];

  for (const field of keys) {
    const fromVal = field in prev ? prev[field] : null;
    const toVal = field in next ? next[field] : null;
    if (canonicalJson(fromVal) === canonicalJson(toVal)) continue;
    diffs.push({ field, from: fromVal, to: toVal });
  }
  return diffs;
}

export function normalizeAuditActor(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'owner';
  return sanitizeString(trimmed).slice(0, MAX_ACTOR_CHARS) || 'owner';
}

export function normalizeAuditSummary(raw?: string): string | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return undefined;
  return sanitizeString(trimmed).slice(0, MAX_SUMMARY_CHARS);
}

export function normalizeAuditResourceId(raw: string): string {
  return raw.trim().slice(0, MAX_RESOURCE_ID_CHARS) || 'default';
}

/**
 * Best-effort audit emitter for mutating HTTP handlers: failures are logged as
 * structured warnings (never silently swallowed) so operator saves stay reliable.
 */
export function emitAuditSafely(store: AuditRecorder | undefined, input: RecordAuditInput): void {
  if (!store) return;
  try {
    store.record(input);
  } catch (error) {
    logEvent('warn', 'settings_audit_emit_failed', {
      resourceType: input.resourceType,
      action: input.action,
      error: describeErrorDetail(error),
    });
  }
}

import { isRecord } from './sqlite-values';

/**
 * #961: group anti-forward guard, flag-only v1.
 *
 * Business community groups get flooded with forwarded newsletter promos.
 * This module is the pure core: the owner config (default-off kill switch
 * plus per-group opt-in), bounded-depth forwarded-newsletter provenance
 * detection over the raw transport payload, the sales-signal combination
 * check, and the flag verdict. Flagging only ever records an owner-review
 * item (group-anti-forward-store.ts); nothing is deleted, no sender is
 * muted or banned, and no customer-facing message is sent. Any future
 * auto-action needs its own issue and owner decision.
 *
 * Idea from glarceny/WhatsApp-AI-Agent @ 29b279f (MIT): detection walks
 * `forwardedNewsletterMessageInfo` at bounded depth, sales mode requires a
 * signal combination rather than one keyword, and senders/channels can be
 * exempted. Reimplemented for this stack; no copied code.
 */

export const ANTI_FORWARD_MODES = ['flag', 'sales-guard'] as const;
export type AntiForwardMode = typeof ANTI_FORWARD_MODES[number];

export interface GroupAntiForwardRule {
  /** Group JID ending in @g.us; the group opts in by being listed. */
  groupId: string;
  /** flag: every forwarded-newsletter post. sales-guard: only with the sales-signal combination. */
  mode: AntiForwardMode;
  /** Sender JIDs or bare phone numbers whose forwards never flag. */
  exemptSenders: string[];
  /** Newsletter JIDs whose forwards never flag. */
  exemptChannels: string[];
}

export interface GroupAntiForwardConfig {
  /** Master switch and kill switch: false (the default) is today's behavior exactly. */
  enabled: boolean;
  groups: GroupAntiForwardRule[];
}

export const DEFAULT_GROUP_ANTI_FORWARD_CONFIG: GroupAntiForwardConfig = { enabled: false, groups: [] };

export const ANTI_FORWARD_MAX_GROUPS = 100;
export const ANTI_FORWARD_MAX_EXEMPTIONS = 100;

const GROUP_ID = /^[0-9][0-9-]{4,40}@g\.us$/;
const JID_LIKE = /^[0-9A-Za-z][0-9A-Za-z._-]{2,63}(@[a-z.]+)?$/;

function isExemptionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= ANTI_FORWARD_MAX_EXEMPTIONS &&
    value.every((entry) => typeof entry === 'string' && JID_LIKE.test(entry.trim())) &&
    new Set(value.map((entry) => entry.trim())).size === value.length;
}

function isGroupRule(value: unknown): value is GroupAntiForwardRule {
  return isRecord(value) &&
    Object.keys(value).every((key) => ['groupId', 'mode', 'exemptSenders', 'exemptChannels'].includes(key)) &&
    typeof value.groupId === 'string' && GROUP_ID.test(value.groupId) &&
    typeof value.mode === 'string' && (ANTI_FORWARD_MODES as readonly string[]).includes(value.mode) &&
    isExemptionList(value.exemptSenders) && isExemptionList(value.exemptChannels);
}

/** Fail-closed shape check shared by every settings boundary. */
export function isGroupAntiForwardConfig(value: unknown): value is GroupAntiForwardConfig {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => key === 'enabled' || key === 'groups')) return false;
  if (typeof value.enabled !== 'boolean') return false;
  if (!Array.isArray(value.groups) || value.groups.length > ANTI_FORWARD_MAX_GROUPS) return false;
  if (!value.groups.every(isGroupRule)) return false;
  const rules: GroupAntiForwardRule[] = value.groups;
  return new Set(rules.map((rule) => rule.groupId)).size === rules.length;
}

/** The owner's config, or the disabled default when the persona never set one. */
export function resolveGroupAntiForwardConfig(
  persona: { groupAntiForward?: GroupAntiForwardConfig },
): GroupAntiForwardConfig {
  return persona.groupAntiForward ?? DEFAULT_GROUP_ANTI_FORWARD_CONFIG;
}

/**
 * Forwarded-newsletter provenance as carried on the transport payload
 * (Baileys `contextInfo.forwardedNewsletterMessageInfo`). Every field is
 * best-effort metadata; the presence of the object is the signal. Meta
 * Cloud webhooks carry no such field, so provenance is absent there and
 * never guessed.
 */
export interface ForwardedNewsletterProvenance {
  newsletterJid?: string;
  newsletterName?: string;
  serverMessageId?: number;
}

const PROVENANCE_MAX_DEPTH = 6;
const PROVENANCE_MAX_NODES = 512;

function decodeProvenance(value: Record<string, unknown>): ForwardedNewsletterProvenance {
  const provenance: ForwardedNewsletterProvenance = {};
  if (typeof value.newsletterJid === 'string' && JID_LIKE.test(value.newsletterJid.trim())) {
    provenance.newsletterJid = value.newsletterJid.trim();
  }
  if (typeof value.newsletterName === 'string' && value.newsletterName.trim().length > 0) {
    provenance.newsletterName = value.newsletterName.trim().slice(0, 120);
  }
  if (typeof value.serverMessageId === 'number' && Number.isSafeInteger(value.serverMessageId) &&
      value.serverMessageId >= 0) {
    provenance.serverMessageId = value.serverMessageId;
  }
  return provenance;
}

/**
 * Bounded-depth, node-budgeted, cycle-safe walk for the provenance object.
 * The quoted subtree is never entered: replying to a forwarded post does
 * not make the reply itself a forward. Ordinary forwards (isForwarded /
 * forwardingScore without newsletter info) yield no signal.
 */
export function extractForwardedNewsletterProvenance(
  raw: unknown,
): ForwardedNewsletterProvenance | undefined {
  let nodes = 0;
  const seen = new WeakSet<object>();
  const walk = (value: unknown, depth: number): ForwardedNewsletterProvenance | undefined => {
    if (!isRecord(value) || depth > PROVENANCE_MAX_DEPTH) return undefined;
    if (seen.has(value)) return undefined;
    seen.add(value);
    nodes += 1;
    if (nodes > PROVENANCE_MAX_NODES) return undefined;
    const info = value.forwardedNewsletterMessageInfo;
    if (isRecord(info)) return decodeProvenance(info);
    for (const [key, child] of Object.entries(value)) {
      if (key === 'quotedMessage') continue;
      if (Array.isArray(child)) {
        for (const entry of child.slice(0, 32)) {
          const found = walk(entry, depth + 1);
          if (found) return found;
        }
      } else {
        const found = walk(child, depth + 1);
        if (found) return found;
      }
      if (nodes > PROVENANCE_MAX_NODES) return undefined;
    }
    return undefined;
  };
  return walk(raw, 0);
}

export const SALES_SIGNALS = ['price', 'cta', 'urgency', 'contact'] as const;
export type SalesSignal = typeof SALES_SIGNALS[number];

/** Text past this many characters is never scanned; promos state their pitch early. */
const SALES_SCAN_MAX_CHARS = 8192;

const CTA_PHRASES = [
  'order now', 'buy now', 'book now', 'shop now', 'get yours', 'dm to order',
  'message us', 'contact us', 'whatsapp us', 'call now', 'sign up', 'subscribe now',
  'اطلب دلوقتي', 'اطلب الآن', 'اشتري دلوقتي', 'اشترِ الآن', 'احجز دلوقتي', 'احجز الآن',
  'كلمنا', 'تواصل معانا', 'تواصل معنا', 'راسلنا', 'ابعت رسالة', 'للحجز', 'للطلب',
];
const URGENCY_PHRASES = [
  'limited time', 'limited offer', 'last chance', 'hurry', 'only today', 'ends soon',
  'while stocks last', 'discount', '% off', 'sale ends',
  'لفترة محدودة', 'عرض خاص', 'خصم', 'تخفيض', 'آخر فرصة', 'قبل ما يخلص', 'الكمية محدودة',
];
const PRICE_LABELS = ['price:', 'price is', 'only $', 'السعر', 'بسعر'];
const CURRENCY_TOKENS = new Set([
  'egp', 'usd', 'eur', 'sar', 'aed', 'kwd', 'qar', 'jod', 'le', '$', '€', '£',
  'جنيه', 'جنية', 'ريال', 'درهم', 'دينار', 'دولار', 'يورو', 'ج.م',
]);
const CONTACT_PHRASES = ['wa.me/', 'whatsapp.com', 't.me/', 'bit.ly/', 'tinyurl.com'];

/**
 * Lowercase, fold Arabic-Indic digits to ASCII, drop tatweel/diacritics.
 * Single pass over a bounded slice; no regex over untrusted text.
 */
function normalizeForSignals(text: string): string {
  const bounded = text.slice(0, SALES_SCAN_MAX_CHARS).toLowerCase();
  let out = '';
  for (const char of bounded) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x660 && code <= 0x669) out += String(code - 0x660);
    else if (code >= 0x6f0 && code <= 0x6f9) out += String(code - 0x6f0);
    else if (code === 0x640 || (code >= 0x64b && code <= 0x652)) continue;
    else out += char;
  }
  return out;
}

function hasPriceSignal(normalized: string): boolean {
  if (PRICE_LABELS.some((label) => normalized.includes(label))) {
    // A price label alone is a label, not a price: require a digit nearby.
    return /[0-9]/.test(normalized);
  }
  // Currency token adjacent to a number, either order ("499 EGP", "EGP 499", "$49").
  const tokens = normalized.split(/[\s,;|()[\]{}<>]+/)
    .map((token) => token.replace(/^[.!?؟،:؛"'«»]+|[.!?؟،:؛"'«»]+$/g, ''))
    .filter(Boolean).slice(0, 2048);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? '';
    const isAmount = /^[0-9][0-9.,]*$/.test(token);
    if (!isAmount) continue;
    const before = tokens[i - 1] ?? '';
    const after = tokens[i + 1] ?? '';
    if (CURRENCY_TOKENS.has(before) || CURRENCY_TOKENS.has(after)) return true;
    if (before.endsWith('$') || before.endsWith('€') || after.startsWith('$') || after.startsWith('€')) return true;
  }
  return false;
}

/**
 * The sales-signal classes present in a message. Sales-guard mode flags
 * only on a combination: at least two classes, one of them price or CTA,
 * so a news post mentioning a discount or a price rise never flags.
 */
export function salesSignals(text: string): SalesSignal[] {
  const normalized = normalizeForSignals(text);
  const signals: SalesSignal[] = [];
  if (hasPriceSignal(normalized)) signals.push('price');
  if (CTA_PHRASES.some((phrase) => normalized.includes(phrase))) signals.push('cta');
  if (URGENCY_PHRASES.some((phrase) => normalized.includes(phrase))) signals.push('urgency');
  if (CONTACT_PHRASES.some((phrase) => normalized.includes(phrase))) signals.push('contact');
  return signals;
}

export function isSalesCombination(signals: readonly SalesSignal[]): boolean {
  return signals.length >= 2 && (signals.includes('price') || signals.includes('cta'));
}

/** Compare JIDs by full form and by bare phone digits (device suffix dropped). */
function identityKeys(jid: string): Set<string> {
  const trimmed = jid.trim().toLowerCase();
  const keys = new Set([trimmed]);
  const local = trimmed.split('@')[0]?.split(':')[0] ?? '';
  const digits = local.replace(/[^0-9]/g, '');
  if (digits.length >= 7) keys.add(digits);
  return keys;
}

function isExempt(exemptions: readonly string[], candidate: string | undefined): boolean {
  if (!candidate) return false;
  const candidateKeys = identityKeys(candidate);
  return exemptions.some((entry) => [...identityKeys(entry)].some((key) => candidateKeys.has(key)));
}

export type AntiForwardReason =
  | 'forwarded_newsletter' | 'sales_signals'
  | 'disabled' | 'not_group' | 'group_not_opted_in' | 'owner'
  | 'no_provenance' | 'exempt_sender' | 'exempt_channel' | 'no_sales_combination';

function noFlag(reason: AntiForwardReason, signals: SalesSignal[] = []): AntiForwardVerdict {
  return { action: 'none', reason, signals };
}

export interface AntiForwardVerdict {
  action: 'flag' | 'none';
  reason: AntiForwardReason;
  mode?: AntiForwardMode;
  signals: SalesSignal[];
}

/** Pure verdict for one inbound group message. Flag-only: no side effects here. */
export function evaluateAntiForward(input: {
  config: GroupAntiForwardConfig;
  chatId: string;
  sender: string;
  isFromMe: boolean;
  provenance: ForwardedNewsletterProvenance | undefined;
  text: string;
}): AntiForwardVerdict {
  if (!input.config.enabled) return noFlag('disabled');
  if (!input.chatId.endsWith('@g.us')) return noFlag('not_group');
  const rule = input.config.groups.find((entry) => entry.groupId === input.chatId);
  if (!rule) return noFlag('group_not_opted_in');
  if (input.isFromMe) return noFlag('owner');
  if (!input.provenance) return noFlag('no_provenance');
  if (isExempt(rule.exemptSenders, input.sender)) return noFlag('exempt_sender');
  if (isExempt(rule.exemptChannels, input.provenance.newsletterJid)) return noFlag('exempt_channel');
  if (rule.mode === 'flag') {
    return { action: 'flag', reason: 'forwarded_newsletter', mode: rule.mode, signals: [] };
  }
  const signals = salesSignals(input.text);
  if (!isSalesCombination(signals)) return noFlag('no_sales_combination', signals);
  return { action: 'flag', reason: 'sales_signals', mode: rule.mode, signals };
}

import type { AttributionStore } from './store';
import { FUNNEL_REF_TOKEN_LENGTH } from './store';
import type { ClickIdKind, FunnelEntrySurface } from './types';

/**
 * #463 slice b: funnel-page capture wiring. A landing page sees the ad click
 * (gclid/fbclid/ctwa_clid + UTMs) but no chat exists yet; the WhatsApp handoff
 * carries a one-time ref token in the prefilled message, and the first inbound
 * carrying that token binds the click to the chat. Capture therefore happens at
 * first touch on the page, binding at first touch in the conversation, and the
 * touch keeps the click's capturedAt so conversion expiry (#463 slice a) judges
 * the real click age.
 */

export interface FunnelParams {
  fbclid?: string;
  gclid?: string;
  /** Google iOS click ids; the upload names a different field for each kind. */
  gbraid?: string;
  wbraid?: string;
  ctwaClid?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
}

const CLICK_ID = /^[A-Za-z0-9._~+/=-]{1,1024}$/;
const UTM_MAX_LENGTH = 128;

/** Bounded UTM value: trimmed, control-free, or dropped. Ids only ever reach storage. */
function boundedUtm(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 31 && code !== 127) cleaned += char;
  }
  cleaned = cleaned.trim();
  if (!cleaned || cleaned.length > UTM_MAX_LENGTH) return undefined;
  return cleaned;
}

function clickId(value: unknown): string | undefined {
  return typeof value === 'string' && CLICK_ID.test(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses untrusted funnel parameters (query string or JSON body) into typed capture
 * input. More than one click id is a conflict, not a choice: the page cannot prove
 * which platform's click it was, so nothing is captured. A malformed click id
 * likewise captures nothing. UTMs are bounded individually and dropped when unusable.
 * Returns undefined when nothing usable remains.
 */
export function parseFunnelParams(raw: unknown): FunnelParams | undefined {
  if (!isRecord(raw)) return undefined;
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) if (raw[key] !== undefined) return raw[key];
    return undefined;
  };
  const rawGclid = pick('gclid');
  const rawGbraid = pick('gbraid');
  const rawWbraid = pick('wbraid');
  const rawFbclid = pick('fbclid');
  const rawCtwaClid = pick('ctwa_clid', 'ctwaClid');
  const present = [rawGclid, rawGbraid, rawWbraid, rawFbclid, rawCtwaClid]
    .filter((value) => value !== undefined);
  if (present.length > 1) return undefined;
  const gclid = clickId(rawGclid);
  const gbraid = clickId(rawGbraid);
  const wbraid = clickId(rawWbraid);
  const fbclid = clickId(rawFbclid);
  const ctwaClid = clickId(rawCtwaClid);
  if (present.length === 1 && !gclid && !gbraid && !wbraid && !fbclid && !ctwaClid) return undefined;
  const params: FunnelParams = {
    ...(gclid ? { gclid } : {}),
    ...(gbraid ? { gbraid } : {}),
    ...(wbraid ? { wbraid } : {}),
    ...(fbclid ? { fbclid } : {}),
    ...(ctwaClid ? { ctwaClid } : {}),
    ...(boundedUtm(pick('utm_source', 'utmSource')) ? { utmSource: boundedUtm(pick('utm_source', 'utmSource')) } : {}),
    ...(boundedUtm(pick('utm_medium', 'utmMedium')) ? { utmMedium: boundedUtm(pick('utm_medium', 'utmMedium')) } : {}),
    ...(boundedUtm(pick('utm_campaign', 'utmCampaign')) ? { utmCampaign: boundedUtm(pick('utm_campaign', 'utmCampaign')) } : {}),
    ...(boundedUtm(pick('utm_term', 'utmTerm')) ? { utmTerm: boundedUtm(pick('utm_term', 'utmTerm')) } : {}),
    ...(boundedUtm(pick('utm_content', 'utmContent')) ? { utmContent: boundedUtm(pick('utm_content', 'utmContent')) } : {}),
  };
  if (!params.gclid && !params.gbraid && !params.wbraid && !params.fbclid && !params.ctwaClid && !params.utmSource) return undefined;
  return params;
}

/** The one click a parsed funnel parameter set carries, with its kind. */
export function funnelClickOf(params: FunnelParams): { platform: 'meta' | 'google'; clickId: string; clickIdKind: ClickIdKind } | undefined {
  if (params.gclid) return { platform: 'google', clickId: params.gclid, clickIdKind: 'gclid' };
  if (params.gbraid) return { platform: 'google', clickId: params.gbraid, clickIdKind: 'gbraid' };
  if (params.wbraid) return { platform: 'google', clickId: params.wbraid, clickIdKind: 'wbraid' };
  if (params.ctwaClid) return { platform: 'meta', clickId: params.ctwaClid, clickIdKind: 'ctwa_clid' };
  if (params.fbclid) return { platform: 'meta', clickId: params.fbclid, clickIdKind: 'fbclid' };
  return undefined;
}

export interface FunnelCaptureResult {
  token?: string;
  rejected?: 'no_usable_params';
}

/**
 * Captures one funnel click as a pending touch and returns the ref token the page
 * embeds in the WhatsApp handoff. capturedAt is the click moment (page load), never
 * the later bind moment.
 */
export function captureFunnelClick(
  store: AttributionStore,
  input: { brandId: string; surface: FunnelEntrySurface; params: unknown; capturedAt?: number }
): FunnelCaptureResult {
  const params = parseFunnelParams(input.params);
  if (!params) return { rejected: 'no_usable_params' };
  const click = funnelClickOf(params);
  const platform = click?.platform ?? 'organic';
  const { token } = store.recordPendingClick({
    brandId: input.brandId,
    platform,
    ...(click ? { clickId: click.clickId, clickIdKind: click.clickIdKind } : {}),
    ...(params.utmSource ? { utmSource: params.utmSource } : {}),
    ...(params.utmMedium ? { utmMedium: params.utmMedium } : {}),
    ...(params.utmCampaign ? { utmCampaign: params.utmCampaign } : {}),
    ...(params.utmTerm ? { utmTerm: params.utmTerm } : {}),
    ...(params.utmContent ? { utmContent: params.utmContent } : {}),
    surface: input.surface,
    capturedAt: input.capturedAt ?? Date.now(),
  });
  return { token };
}

/** The handoff line the landing pages append to the prefilled WhatsApp message. */
export function funnelRefLine(token: string): string {
  return `ref:${token}`;
}

const REF_MARKER = 'ref:';
const REF_CHARSET = new Set('0123456789ABCDEFGHJKMNPQRSTVWXYZ');

/**
 * Finds a funnel ref token in inbound text with a single linear scan (no regex over
 * untrusted text). A candidate must be exactly one token long and not run into more
 * token characters, so lookalikes and overlong runs never match.
 */
export function extractFunnelRefToken(text: string): string | undefined {
  if (typeof text !== 'string' || text.length < REF_MARKER.length + FUNNEL_REF_TOKEN_LENGTH) return undefined;
  let from = 0;
  for (;;) {
    const at = text.indexOf(REF_MARKER, from);
    if (at === -1) return undefined;
    const start = at + REF_MARKER.length;
    const end = start + FUNNEL_REF_TOKEN_LENGTH;
    if (end <= text.length) {
      let valid = true;
      for (let i = start; i < end; i += 1) {
        if (!REF_CHARSET.has(text.charAt(i))) { valid = false; break; }
      }
      if (valid && (end === text.length || !REF_CHARSET.has(text.charAt(end)))) {
        return text.slice(start, end);
      }
    }
    from = at + 1;
  }
}

/**
 * Binds the funnel click named by the ref token in an inbound message to its chat.
 * First-touch semantics are the store's: the bound click claims the origin only
 * when no click touch owns it yet, and is otherwise kept as a later touch.
 */
export function bindFunnelRef(
  store: AttributionStore,
  input: { brandId: string; chatId: string; text: string; now?: number }
): { bound: boolean; claimedOrigin: boolean } {
  const token = extractFunnelRefToken(input.text);
  if (!token) return { bound: false, claimedOrigin: false };
  return store.bindPendingClick(token, {
    brandId: input.brandId, chatId: input.chatId, now: input.now ?? Date.now(),
  });
}

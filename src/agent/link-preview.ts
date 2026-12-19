/**
 * #503: link previews on outbound text.
 *
 * A preview fetch is an outbound surface driven by message text, so it rides
 * the same SSRF guard as every other caller-influenced fetch (#420):
 * `guardedFetch` with pinned DNS and bounded, re-validated redirects — never
 * a raw fetch and never Baileys' own URL fetcher. The whole resolution is
 * bounded (time budget, page/thumbnail byte caps), page metadata is treated
 * as untrusted and sanitized before attach, results are cached (with
 * negative caching), and every failure degrades to a plain text send: a
 * preview must never block or meaningfully delay the message it decorates.
 *
 * Transport honesty: Baileys carries caller-supplied preview metadata
 * (matchedText/canonicalUrl/title/description/jpegThumbnail). Meta Cloud
 * generates its own preview server-side from `preview_url`, so the Meta
 * outcome only asserts that flag — this server does not fetch for Meta.
 */

import { isIP } from 'node:net';
import { logEvent } from '../observability/safe-log';
import {
  guardedFetch,
  readBodyCapped,
  type DnsLookup,
  type GuardedSender,
} from '../security/ssrf-guard';
import { sniffImageMime } from './media-bounds';

export interface ResolvedLinkPreview {
  /** Exact substring of the outbound text WhatsApp highlights. */
  matchedText: string;
  /** Final URL after guarded redirects. */
  canonicalUrl: string;
  title: string;
  description?: string;
  /** JPEG bytes small enough for a WhatsApp thumbnail; omitted otherwise. */
  jpegThumbnail?: Buffer;
}

export type LinkPreviewSkipReason =
  | 'no_url'
  | 'disabled'
  | 'blocked'
  | 'fetch_failed'
  | 'unsupported_content'
  | 'no_metadata'
  | 'timeout';

export type LinkPreviewOutcome =
  | { kind: 'attached'; preview: ResolvedLinkPreview }
  | { kind: 'meta_preview' }
  | { kind: 'skipped'; reason: LinkPreviewSkipReason };

export interface LinkPreviewResolver {
  resolve(text: string): Promise<LinkPreviewOutcome>;
}

export interface LinkPreviewResolverDeps {
  /** Owner setting (#503): previews attach unless the owner turned them off. */
  enabled: () => boolean;
  transport: 'baileys' | 'meta';
  /** Hard cap on one resolution (page + thumbnail); the send never waits longer. */
  budgetMs?: number;
  cacheTtlMs?: number;
  negativeTtlMs?: number;
  maxCacheEntries?: number;
  /** Test seams forwarded to guardedFetch; production uses pinned DNS. */
  guarded?: { lookupImpl?: DnsLookup; senderImpl?: GuardedSender };
  now?: () => number;
  logSink?: (line: string) => void;
}

export const LINK_PREVIEW_LIMITS = {
  budgetMs: 2_500,
  /** Page bytes scanned for metadata; head metadata lives early. */
  maxPageBytes: 256 * 1024,
  /** Thumbnail bytes accepted as-is (no image codec dependency to resize). */
  maxThumbnailBytes: 128 * 1024,
  maxThumbnailFetchBytes: 256 * 1024,
  maxTitleChars: 200,
  maxDescriptionChars: 500,
  cacheTtlMs: 6 * 60 * 60 * 1000,
  negativeTtlMs: 5 * 60 * 1000,
  maxCacheEntries: 256,
} as const;

// --- URL detection --------------------------------------------------------
// Linear scan (FL-086): no backtracking regex over message text.

const MAX_SCAN_CHARS = 16_384;
const URL_END_CHARS = new Set([' ', '\t', '\n', '\r', '<', '>', '"', "'", '`']);
const TRAILING_PUNCT = new Set(['.', ',', ';', ':', '!', '?']);

function trimUrlCandidate(candidate: string): string {
  // Bracket balance is counted once; stripping then only decrements, so a
  // long run of closing brackets cannot make trimming quadratic.
  const balance = new Map<string, number>([[')', 0], [']', 0], ['}', 0]]);
  const openerOf: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (const ch of candidate) {
    if (ch === '(') balance.set(')', (balance.get(')') ?? 0) - 1);
    else if (ch === '[') balance.set(']', (balance.get(']') ?? 0) - 1);
    else if (ch === '{') balance.set('}', (balance.get('}') ?? 0) - 1);
    else if (balance.has(ch)) balance.set(ch, (balance.get(ch) ?? 0) + 1);
  }
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1] ?? '';
    if (TRAILING_PUNCT.has(last)) { end -= 1; continue; }
    if (last in openerOf && (balance.get(last) ?? 0) > 0) {
      balance.set(last, (balance.get(last) ?? 0) - 1);
      end -= 1;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

/** First usable http(s) URL in the text, with the exact substring it came from. */
export function detectFirstUrl(text: string): { url: string; matchedText: string } | null {
  const scanned = text.slice(0, MAX_SCAN_CHARS);
  const lower = scanned.toLowerCase();
  let searchFrom = 0;
  for (;;) {
    const httpAt = lower.indexOf('http://', searchFrom);
    const httpsAt = lower.indexOf('https://', searchFrom);
    const start = httpAt === -1 ? httpsAt : httpsAt === -1 ? httpAt : Math.min(httpAt, httpsAt);
    if (start === -1) return null;
    let end = start;
    while (end < scanned.length) {
      const ch = scanned[end] ?? '';
      if (URL_END_CHARS.has(ch) || ch.charCodeAt(0) < 0x20) break;
      end += 1;
    }
    const matchedText = trimUrlCandidate(scanned.slice(start, end));
    try {
      const parsed = new URL(matchedText);
      const host = parsed.hostname;
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && host && (host.includes('.') || isIP(host) !== 0)) {
        return { url: parsed.toString(), matchedText };
      }
    } catch {
      // Not a usable URL; keep scanning after this candidate.
    }
    // Skip the whole token: rescanning inside one long invalid candidate
    // (e.g. a repeated scheme prefix) would make detection quadratic.
    searchFrom = end;
  }
}

// --- Metadata sanitization ------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

function decodeEntities(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const amp = value.indexOf('&', i);
    if (amp === -1) { out += value.slice(i); break; }
    out += value.slice(i, amp);
    const semi = value.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 12) { out += '&'; i = amp + 1; continue; }
    const body = value.slice(amp + 1, semi);
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      out += Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : `&${body};`;
    } else if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      out += Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : `&${body};`;
    } else {
      out += NAMED_ENTITIES[body.toLowerCase()] ?? `&${body};`;
    }
    i = semi + 1;
  }
  return out;
}

/**
 * Untrusted page metadata, made safe to attach: entities decoded, control
 * and bidi-override characters stripped, whitespace collapsed, length
 * capped by code points so a surrogate pair is never split.
 */
export function sanitizePreviewText(value: string, maxChars: number): string {
  const decoded = decodeEntities(value);
  let cleaned = '';
  for (const ch of decoded) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) { cleaned += ' '; continue; }
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    cleaned += ch;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  const points = Array.from(collapsed);
  return points.length > maxChars ? points.slice(0, maxChars).join('').trimEnd() : collapsed;
}

// --- HTML metadata parsing ------------------------------------------------
// Bounded linear scans over untrusted markup: no regex over page content,
// every tag/attribute scan has a hard cap, so adversarial partial prefixes
// cannot make the parser quadratic.

const MAX_TAG_CHARS = 4_096;
const MAX_META_TAGS = 512;
const MAX_TITLE_CHARS_SCAN = 4_096;

function parseTagAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  while (i < tag.length) {
    while (i < tag.length && (tag[i] === ' ' || tag[i] === '\t' || tag[i] === '\n' || tag[i] === '\r' || tag[i] === '/')) i += 1;
    if (i >= tag.length) break;
    const nameStart = i;
    while (i < tag.length && tag[i] !== '=' && tag[i] !== ' ' && tag[i] !== '\t' && tag[i] !== '>' && tag[i] !== '/') i += 1;
    const name = tag.slice(nameStart, i).toLowerCase();
    while (i < tag.length && (tag[i] === ' ' || tag[i] === '\t')) i += 1;
    if (tag[i] !== '=') {
      if (name) attrs.set(name, '');
      continue;
    }
    i += 1;
    while (i < tag.length && (tag[i] === ' ' || tag[i] === '\t')) i += 1;
    const quote = tag[i];
    if (quote === '"' || quote === "'") {
      const valueStart = i + 1;
      const valueEnd = tag.indexOf(quote, valueStart);
      if (valueEnd === -1) break;
      if (name) attrs.set(name, tag.slice(valueStart, valueEnd));
      i = valueEnd + 1;
    } else {
      const valueStart = i;
      while (i < tag.length && tag[i] !== ' ' && tag[i] !== '\t' && tag[i] !== '>' && tag[i] !== '/') i += 1;
      if (name) attrs.set(name, tag.slice(valueStart, i));
    }
  }
  return attrs;
}

export interface ParsedLinkPreview {
  title?: string;
  description?: string;
  imageUrl?: string;
}

/** Open Graph first, then twitter cards, then classic meta/title fallbacks. */
export function parseLinkPreviewHtml(html: string, pageUrl: string): ParsedLinkPreview {
  const bounded = html.slice(0, LINK_PREVIEW_LIMITS.maxPageBytes);
  const lower = bounded.toLowerCase();
  const found = new Map<string, string>();
  const wanted = new Set([
    'og:title', 'twitter:title', 'og:description', 'twitter:description',
    'description', 'og:image', 'og:image:url', 'twitter:image',
  ]);

  let pos = 0;
  let metaCount = 0;
  while (metaCount < MAX_META_TAGS) {
    const tagStart = lower.indexOf('<meta', pos);
    if (tagStart === -1) break;
    metaCount += 1;
    const tagEnd = lower.indexOf('>', tagStart);
    if (tagEnd === -1 || tagEnd - tagStart > MAX_TAG_CHARS) break;
    const attrs = parseTagAttributes(bounded.slice(tagStart + 5, tagEnd));
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    const content = attrs.get('content');
    if (key && content !== undefined && wanted.has(key) && !found.has(key)) {
      found.set(key, content);
    }
    pos = tagEnd + 1;
  }

  let titleElement: string | undefined;
  const titleStart = lower.indexOf('<title');
  if (titleStart !== -1) {
    const openEnd = lower.indexOf('>', titleStart);
    if (openEnd !== -1 && openEnd - titleStart <= MAX_TAG_CHARS) {
      const closeStart = lower.indexOf('</title', openEnd + 1);
      if (closeStart !== -1 && closeStart - openEnd <= MAX_TITLE_CHARS_SCAN) {
        titleElement = bounded.slice(openEnd + 1, closeStart);
      }
    }
  }

  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = found.get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  };

  const rawTitle = pick('og:title', 'twitter:title') ?? titleElement;
  const rawDescription = pick('og:description', 'twitter:description', 'description');
  const rawImage = pick('og:image', 'og:image:url', 'twitter:image');

  const title = rawTitle !== undefined ? sanitizePreviewText(rawTitle, LINK_PREVIEW_LIMITS.maxTitleChars) : '';
  const description = rawDescription !== undefined
    ? sanitizePreviewText(rawDescription, LINK_PREVIEW_LIMITS.maxDescriptionChars)
    : '';
  let imageUrl: string | undefined;
  if (rawImage) {
    try {
      const resolved = new URL(decodeEntities(rawImage.trim()), pageUrl);
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') imageUrl = resolved.toString();
    } catch {
      imageUrl = undefined;
    }
  }

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
}

// --- Resolver -------------------------------------------------------------

interface CacheEntry {
  outcome: LinkPreviewOutcome;
  expiresAt: number;
}

/** Reads at most `maxBytes` of a guarded body; page metadata is early. */
async function readBodyUpTo(body: AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      if (total + chunk.length >= maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
  return Buffer.concat(chunks, total);
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

export function createLinkPreviewResolver(deps: LinkPreviewResolverDeps): LinkPreviewResolver {
  const budgetMs = deps.budgetMs ?? LINK_PREVIEW_LIMITS.budgetMs;
  const cacheTtlMs = deps.cacheTtlMs ?? LINK_PREVIEW_LIMITS.cacheTtlMs;
  const negativeTtlMs = deps.negativeTtlMs ?? LINK_PREVIEW_LIMITS.negativeTtlMs;
  const maxCacheEntries = deps.maxCacheEntries ?? LINK_PREVIEW_LIMITS.maxCacheEntries;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<LinkPreviewOutcome>>();

  const logOutcome = (outcome: LinkPreviewOutcome, host: string, cached: boolean): void => {
    logEvent('info', 'link_preview', {
      outcome: outcome.kind,
      ...(outcome.kind === 'skipped' ? { reason: outcome.reason } : {}),
      host,
      cached,
      transport: deps.transport,
    }, deps.logSink);
  };

  const storeCache = (key: string, outcome: LinkPreviewOutcome): void => {
    if (cache.size >= maxCacheEntries && !cache.has(key)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    const ttl = outcome.kind === 'attached' ? cacheTtlMs : negativeTtlMs;
    cache.set(key, { outcome, expiresAt: now() + ttl });
  };

  const fetchThumbnail = async (imageUrl: string, remainingMs: number): Promise<Buffer | undefined> => {
    if (remainingMs < 100) return undefined;
    try {
      const result = await guardedFetch(imageUrl, {
        method: 'GET',
        headers: { accept: 'image/jpeg' },
      }, {
        surface: 'link-preview-thumbnail',
        redirectPolicy: 'media',
        timeoutMs: remainingMs,
        allowPrivate: false,
        ...deps.guarded,
      });
      if (!result.ok || result.status < 200 || result.status >= 300) return undefined;
      const bytes = await readBodyCapped(result.body, LINK_PREVIEW_LIMITS.maxThumbnailFetchBytes);
      if (bytes.length > LINK_PREVIEW_LIMITS.maxThumbnailBytes) return undefined;
      return sniffImageMime(bytes) === 'jpeg' ? bytes : undefined;
    } catch {
      return undefined;
    }
  };

  const fetchPreview = async (detected: { url: string; matchedText: string }): Promise<LinkPreviewOutcome> => {
    const startedAt = now();
    let result;
    try {
      result = await guardedFetch(detected.url, {
        method: 'GET',
        headers: {
          accept: 'text/html, application/xhtml+xml',
          'user-agent': 'whatsapp-agent-link-preview/1.0',
        },
      }, {
        surface: 'link-preview',
        redirectPolicy: 'media',
        timeoutMs: budgetMs,
        allowPrivate: false,
        ...deps.guarded,
      });
    } catch (error) {
      return { kind: 'skipped', reason: isTimeoutError(error) ? 'timeout' : 'fetch_failed' };
    }
    if (!result.ok) return { kind: 'skipped', reason: 'blocked' };
    if (result.status < 200 || result.status >= 300) return { kind: 'skipped', reason: 'fetch_failed' };
    const contentType = (result.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      return { kind: 'skipped', reason: 'unsupported_content' };
    }

    let html: string;
    try {
      const bytes = await readBodyUpTo(result.body, LINK_PREVIEW_LIMITS.maxPageBytes);
      html = new TextDecoder('utf-8').decode(bytes);
    } catch (error) {
      return { kind: 'skipped', reason: isTimeoutError(error) ? 'timeout' : 'fetch_failed' };
    }

    const parsed = parseLinkPreviewHtml(html, result.finalUrl);
    if (!parsed.title && !parsed.description) return { kind: 'skipped', reason: 'no_metadata' };

    let host = '';
    try { host = new URL(result.finalUrl).hostname; } catch { host = ''; }
    const preview: ResolvedLinkPreview = {
      matchedText: detected.matchedText,
      canonicalUrl: result.finalUrl,
      title: parsed.title ?? host,
      ...(parsed.description ? { description: parsed.description } : {}),
    };
    if (parsed.imageUrl) {
      const remainingMs = budgetMs - (now() - startedAt);
      const thumbnail = await fetchThumbnail(parsed.imageUrl, remainingMs);
      if (thumbnail) preview.jpegThumbnail = thumbnail;
    }
    return { kind: 'attached', preview };
  };

  return {
    async resolve(text: string): Promise<LinkPreviewOutcome> {
      const detected = detectFirstUrl(text);
      if (!detected) return { kind: 'skipped', reason: 'no_url' };
      let host = '';
      try { host = new URL(detected.url).hostname; } catch { host = ''; }

      if (!deps.enabled()) {
        const outcome: LinkPreviewOutcome = { kind: 'skipped', reason: 'disabled' };
        logOutcome(outcome, host, false);
        return outcome;
      }
      if (deps.transport === 'meta') {
        // Meta generates the preview server-side; fetching here would only
        // add latency and a second, divergent metadata source.
        const outcome: LinkPreviewOutcome = { kind: 'meta_preview' };
        logOutcome(outcome, host, false);
        return outcome;
      }

      const cached = cache.get(detected.url);
      if (cached && cached.expiresAt > now()) {
        logOutcome(cached.outcome, host, true);
        return cached.outcome;
      }
      if (cached) cache.delete(detected.url);

      const pending = inFlight.get(detected.url);
      if (pending) return pending;

      const work = (async (): Promise<LinkPreviewOutcome> => {
        // Hard budget: even a body stream that ignores aborts cannot hold
        // the send past budgetMs; the late fetch result is discarded.
        const outcome = await Promise.race([
          fetchPreview(detected),
          new Promise<LinkPreviewOutcome>((resolve) => {
            setTimeout(() => resolve({ kind: 'skipped', reason: 'timeout' }), budgetMs);
          }),
        ]);
        storeCache(detected.url, outcome);
        logOutcome(outcome, host, false);
        return outcome;
      })();
      inFlight.set(detected.url, work);
      try {
        return await work;
      } finally {
        inFlight.delete(detected.url);
      }
    },
  };
}

const RESERVED_TLDS = new Set([
  'local',
  'localhost',
  'internal',
  'test',
  'example',
  'invalid',
  'lan',
]);

export const DEFAULT_APP_ROUTE_ROOTS = new Set([
  'dashboard',
  'chats',
  'crm',
  'broadcast',
  'persona',
  'brand',
  'settings',
  'team',
  'start',
  'lp',
]);

export interface InventedHostLinkOptions {
  /** Known internal route prefixes eligible for relative rewrite. */
  routeRoots?: ReadonlySet<string>;
  /** This instance's own public origin (e.g. https://app.example.com); never rewritten. */
  ownOrigin?: string | null;
}

function isLoopbackHost(hostname: string): boolean {
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname === '0.0.0.0'
  ) {
    return true;
  }
  if (!hostname.startsWith('127.')) return false;
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (part.length === 0 || part.length > 3) return false;
    for (let i = 0; i < part.length; i += 1) {
      const code = part.charCodeAt(i);
      if (code < 48 || code > 57) return false;
    }
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isReservedHost(hostname: string): boolean {
  const dot = hostname.lastIndexOf('.');
  if (dot === -1) return false;
  return RESERVED_TLDS.has(hostname.slice(dot + 1));
}

function isUrlChar(ch: string, allowBrackets: boolean): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 32 || code >= 127) return false;
  if (!allowBrackets && (ch === '[' || ch === ']')) return false;
  return (
    ch !== '<' &&
    ch !== '>' &&
    ch !== '"' &&
    ch !== "'" &&
    ch !== '`' &&
    ch !== '(' &&
    ch !== ')'
  );
}

function trimTrailingPunctuation(raw: string): { url: string; suffix: string } {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?') {
      end -= 1;
    } else {
      break;
    }
  }
  return { url: raw.slice(0, end), suffix: raw.slice(end) };
}

function toRelativeRouteIfInvented(
  rawUrl: string,
  routeRoots: ReadonlySet<string>,
  ownOrigin: string | null,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (ownOrigin && parsed.origin === ownOrigin) return null;

  const host = parsed.hostname.toLowerCase();
  const loopback = isLoopbackHost(host);
  const reserved = isReservedHost(host);
  if (!loopback && !reserved) return null;

  const firstSegment = parsed.pathname.split('/').find(Boolean)?.toLowerCase() ?? '';
  if (!firstSegment || !routeRoots.has(firstSegment)) {
    return null;
  }

  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Single-pass linear-time sanitizer (FL-086) that rewrites hallucinated
 * localhost / reserved-TLD dashboard links into safe relative paths while
 * leaving fenced code blocks, inline code spans, and external URLs untouched.
 */
export function sanitizeInventedHostLinks(
  text: string,
  options: InventedHostLinkOptions = {},
): string {
  if (!text.includes('://')) return text;

  const routeRoots = options.routeRoots ?? DEFAULT_APP_ROUTE_ROOTS;
  const ownOrigin = options.ownOrigin ?? null;

  const out: string[] = [];
  let i = 0;
  let inFence = false;
  let inInlineCode = false;
  const n = text.length;

  while (i < n) {
    if (!inInlineCode && text.startsWith('```', i)) {
      inFence = !inFence;
      out.push('```');
      i += 3;
      continue;
    }

    if (!inFence && text[i] === '`') {
      inInlineCode = !inInlineCode;
      out.push('`');
      i += 1;
      continue;
    }

    if (
      !inFence &&
      !inInlineCode &&
      (text.startsWith('http://', i) || text.startsWith('https://', i))
    ) {
      const schemeEnd = text.startsWith('https://', i) ? i + 8 : i + 7;
      let end = schemeEnd;
      let inAuthority = true;
      while (end < n) {
        const ch = text.charAt(end);
        if (ch === '/' || ch === '?' || ch === '#') inAuthority = false;
        if (!isUrlChar(ch, inAuthority)) break;
        end += 1;
      }
      const raw = text.slice(i, end);
      const { url, suffix } = trimTrailingPunctuation(raw);
      const replacement = toRelativeRouteIfInvented(url, routeRoots, ownOrigin);
      out.push(replacement !== null ? `${replacement}${suffix}` : raw);
      i = end;
      continue;
    }

    out.push(text.charAt(i));
    i += 1;
  }

  return out.join('');
}

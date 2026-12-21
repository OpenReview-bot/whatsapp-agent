/**
 * #463 slice b: funnel-click capture for the public marketing pages. The server
 * captures the ad click on the landing GET and sets the `wa_attr_ref` cookie;
 * when no cookie exists (SPA navigation, blocked cookie), the page reports its
 * query params to the capture endpoint instead. Either way the ref token rides
 * the WhatsApp prefill text, and the first inbound carrying it binds the click
 * to the conversation. Format contract with the backend: the token is the
 * 26-character code after `ref:` on its own line.
 */

const REF_COOKIE = 'wa_attr_ref';
const REF_STORAGE_KEY = 'wa_attr_ref';
const CLICK_PARAMS = ['gclid', 'fbclid', 'ctwa_clid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  for (const part of document.cookie.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name && rest.length) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

function readStoredRef(): string | undefined {
  try {
    return window.sessionStorage.getItem(REF_STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function storeRef(token: string): void {
  try {
    window.sessionStorage.setItem(REF_STORAGE_KEY, token);
  } catch {
    // Private-mode storage failures only lose the SPA-navigation fallback.
  }
}

/** The ref token for this visit, capturing the click first when needed. */
export async function resolveFunnelRef(): Promise<string | undefined> {
  if (typeof window === 'undefined') return undefined;
  const existing = readCookie(REF_COOKIE) ?? readStoredRef();
  if (existing) return existing;
  const search = new URLSearchParams(window.location.search);
  const params: Record<string, string> = {};
  for (const key of CLICK_PARAMS) {
    const value = search.get(key);
    if (value) params[key] = value;
  }
  if (!Object.keys(params).length) return undefined;
  try {
    const response = await fetch('/api/attribution/funnel-capture', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: window.location.pathname.startsWith('/lp/') ? 'lp' : 'start',
        params,
      }),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'token' in body && typeof body.token === 'string' && body.token) {
      storeRef(body.token);
      return body.token;
    }
  } catch {
    // Capture must never break the page or its WhatsApp handoff.
  }
  return undefined;
}

/** Appends the ref line the backend binds on first inbound. */
export function appendFunnelRef(text: string, token: string | undefined): string {
  if (!token) return text;
  return `${text}\nref:${token}`;
}

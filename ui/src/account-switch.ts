import { useEffect } from 'react';

/**
 * #219 (AC-24): when the account behind this dashboard changes (an operator points the address at
 * another account's process), everything the page holds belongs to the old account. The page then
 * clears session storage and reloads, so no stale chat, draft or event from the old account stays
 * on screen. A runtime with no registered account reports null, which never counts as a switch.
 */
export function accountSwitched(known: string | null | undefined, next: string | null): boolean {
  return known !== undefined && known !== next;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The id of the account this server process serves, null when it serves none, undefined when unknown. */
type Send = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchCurrentAccountId(send: Send = (url, init) => fetch(url, init)): Promise<string | null | undefined> {
  try {
    const response = await send('/api/account/current', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (!isRecord(body)) return undefined;
    if (body.account === null) return null;
    return isRecord(body.account) && typeof body.account.id === 'string' && /^acct_[0-9a-f-]{36}$/.test(body.account.id) ? body.account.id : undefined;
  } catch {
    return undefined;
  }
}

const CHECK_MS = 60_000;

export function useAccountSwitchGuard(): void {
  useEffect(() => {
    let known: string | null | undefined;
    let stopped = false;
    const check = async () => {
      const next = await fetchCurrentAccountId();
      if (stopped || next === undefined) return;
      if (accountSwitched(known, next)) {
        stopped = true;
        try { window.sessionStorage.clear(); } catch { /* storage may be unavailable */ }
        window.location.reload();
        return;
      }
      known = next;
    };
    void check();
    const timer = window.setInterval(() => { void check(); }, CHECK_MS);
    const onFocus = () => { void check(); };
    window.addEventListener('focus', onFocus);
    return () => { stopped = true; window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, []);
}

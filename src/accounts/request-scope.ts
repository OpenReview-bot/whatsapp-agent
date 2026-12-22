/**
 * #219 (AC-24): the account scope every API request carries.
 *
 * One process serves one account (#505), so a request reaches only that account's data. A caller
 * may still name the account it means, with the `X-WA-Account` header or, for an EventSource that
 * cannot set headers, the `waAccount` query parameter. Naming any other account is refused with a
 * typed error before the route runs, so a misdirected read, write, export or event subscription
 * never succeeds against the wrong account. Every answer from a bound process names its account in
 * `X-WA-Account`, so a client can notice when the account behind an address changes.
 *
 * Registry routes (/api/accounts) manage every account and are exempt. The check runs after the
 * owner gate, so an unauthenticated caller learns nothing about which accounts exist.
 */
import type { Context, Hono, Next } from 'hono';
import type { AccountRegistry } from './account-registry';

export const ACCOUNT_HEADER = 'X-WA-Account';
export const ACCOUNT_QUERY = 'waAccount';

export type AccountScopeDecision =
  | { ok: true }
  | { ok: false; status: 403 | 409; error: 'ACCOUNT_SCOPE_MISMATCH' | 'ACCOUNT_SELECTION_REQUIRED' | 'ACCOUNT_SCOPE_UNAVAILABLE'; reason?: string };

/** Decide whether a request that names `selector` may reach the account this process serves. */
export function decideAccountScope(selector: string, registry: AccountRegistry | undefined, accountId: string | undefined): AccountScopeDecision {
  if (!registry || !accountId) return { ok: false, status: 409, error: 'ACCOUNT_SCOPE_UNAVAILABLE' };
  const selection = registry.resolveSelector(selector);
  if (!selection.ok) return { ok: false, status: 409, error: 'ACCOUNT_SELECTION_REQUIRED', reason: selection.reason };
  return selection.account.id === accountId ? { ok: true } : { ok: false, status: 403, error: 'ACCOUNT_SCOPE_MISMATCH' };
}

export function accountScopeMiddleware(deps: { registry?: () => AccountRegistry | undefined; accountId?: string }) {
  return async (c: Context, next: Next): Promise<Response | undefined> => {
    const url = new URL(c.req.url);
    if (!url.pathname.startsWith('/api/')) { await next(); return undefined; }
    if (deps.accountId) c.header(ACCOUNT_HEADER, deps.accountId);
    const selector = (c.req.header(ACCOUNT_HEADER) ?? url.searchParams.get(ACCOUNT_QUERY) ?? '').trim();
    if (!selector || url.pathname === '/api/accounts' || url.pathname.startsWith('/api/accounts/')) { await next(); return undefined; }
    const decision = decideAccountScope(selector, deps.registry?.(), deps.accountId);
    if (!decision.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: decision.error, ...(decision.reason ? { reason: decision.reason } : {}), servedAccountId: deps.accountId ?? null }, decision.status);
    }
    await next();
    return undefined;
  };
}

export function registerAccountScope(app: Hono, deps: { registry?: () => AccountRegistry | undefined; accountId?: string }): void {
  app.use('*', accountScopeMiddleware(deps));
}

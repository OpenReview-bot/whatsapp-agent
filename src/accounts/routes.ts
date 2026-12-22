/**
 * #217: owner routes for the account registry. Every route is owner-only and answers 503 while no
 * registry is configured. Refusals come back by name so the dashboard can say what is missing.
 *
 * #218: rename changes only the alias, `default` sets the explicit default, and `resolve` answers an
 * id or alias (or the default) with the account, or 409 `ACCOUNT_SELECTION_REQUIRED` and the
 * candidates when the request could mean more than one account or none.
 *
 * Deleting is two-phase and never removes files itself: `delete` marks a suspended account for
 * deletion; `confirm-delete` records the tombstone only after the operator has purged that
 * account's own data and session directories, which this route checks are gone.
 */
import { existsSync } from 'node:fs';
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import type { AccountRefusal, AccountRegistry, AccountResult } from './account-registry';
import { isAccountId } from './account-registry';

const BASE = '/api/accounts';
const MAX_BODY = 4096;

const REFUSAL_STATUS: Record<AccountRefusal, 400 | 404 | 409> = {
  invalid_input: 400, account_not_found: 404, directory_in_use: 409, directory_overlap: 409,
  not_active: 409, not_suspended: 409, not_pending_delete: 409, deleted: 409, alias_taken: 409, pairing_in_progress: 409, pairing_not_approved: 409,
};

export interface AccountRouteDeps {
  registry?: () => AccountRegistry | undefined;
  /** The account this process runs as, when bound. It cannot suspend or delete itself here. */
  currentAccountId?: string;
  now?: () => number;
  directoryExists?: (path: string) => boolean;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

const TOO_LARGE = Symbol('too-large');

/** The parsed JSON body, undefined when it is missing or malformed, or TOO_LARGE past the cap. */
async function readJson(c: Context): Promise<unknown> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(c.req.header('content-type') ?? '')) return undefined;
  let text: string;
  try {
    text = await readRequestBodyTextWithCap(c.req.raw, MAX_BODY);
  } catch (error) {
    return error instanceof MediaTooLargeError ? TOO_LARGE : undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}

const tooLarge = (c: Context) => c.json({ error: 'BODY_TOO_LARGE', limitBytes: MAX_BODY }, 413);

const answer = (c: Context, result: AccountResult<unknown>) => (result.ok
  ? c.json({ account: result.value })
  : c.json({ error: result.refusal.toUpperCase(), ...(result.detail ? { detail: result.detail } : {}) }, REFUSAL_STATUS[result.refusal]));
const idOf = (c: Context): string | undefined => {
  const id = c.req.param('id');
  return isAccountId(id) ? id : undefined;
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function registerAccountRoutes(app: Hono, deps: AccountRouteDeps, isOwner: (c: Context) => boolean): void {
  const now = () => deps.now?.() ?? Date.now();
  const exists = deps.directoryExists ?? existsSync;
  const guard = (c: Context): Response | AccountRegistry => {
    c.header('Cache-Control', 'no-store');
    if (!isOwner(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    const registry = deps.registry?.();
    return registry ?? c.json({ error: 'ACCOUNT_REGISTRY_DISABLED' }, 503);
  };

  app.get(BASE, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const query = new URL(c.req.url).searchParams;
    const include = query.get('includeDeleted');
    if ([...query.keys()].some(key => key !== 'includeDeleted') || (include !== null && include !== 'true' && include !== 'false')) {
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    return c.json({ items: registry.list(include === 'true'), currentAccountId: deps.currentAccountId ?? null, defaultAccountId: registry.defaultAccountId() ?? null });
  });

  // Registered before /:id so the literal path is not read as an id.
  app.get(`${BASE}/resolve`, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const query = new URL(c.req.url).searchParams;
    if ([...query.keys()].some(key => key !== 'selector')) return c.json({ error: 'INVALID_REQUEST' }, 400);
    const selection = registry.resolveSelector(query.get('selector') ?? undefined);
    return selection.ok
      ? c.json({ account: selection.account })
      : c.json({ error: 'ACCOUNT_SELECTION_REQUIRED', reason: selection.reason, candidates: selection.candidates }, 409);
  });

  app.get(`${BASE}/:id`, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    const account = registry.get(id);
    return account ? c.json({ account, audit: registry.auditTrail(id) }) : c.json({ error: 'ACCOUNT_NOT_FOUND' }, 404);
  });

  app.post(BASE, async (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const body = await readJson(c);
    if (body === TOO_LARGE) return tooLarge(c);
    if (!record(body)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    const transport: unknown = body.transport;
    if (transport !== 'baileys' && transport !== 'meta-cloud') return c.json({ error: 'INVALID_INPUT' }, 400);
    const result = registry.create({
      label: text(body.label),
      alias: text(body.alias) || null,
      transport,
      brandId: text(body.brandId),
      numberAttribute: text(body.numberAttribute) || null,
      dataDir: text(body.dataDir),
      sessionDir: text(body.sessionDir),
    }, 'owner', now());
    return result.ok ? c.json({ account: result.value }, 201) : answer(c, result);
  });

  app.post(`${BASE}/:id/suspend`, async (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    if (id === deps.currentAccountId) return c.json({ error: 'CURRENT_ACCOUNT' }, 409);
    const body = await readJson(c);
    if (body === TOO_LARGE) return tooLarge(c);
    const reason = record(body) ? text(body.reason) : '';
    if (!reason.trim()) return c.json({ error: 'REASON_REQUIRED' }, 400);
    return answer(c, registry.suspend(id, 'owner', reason, now()));
  });

  app.post(`${BASE}/:id/rename`, async (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    const body = await readJson(c);
    if (body === TOO_LARGE) return tooLarge(c);
    const alias = record(body) ? text(body.alias) : '';
    if (!alias) return c.json({ error: 'ALIAS_REQUIRED' }, 400);
    return answer(c, registry.rename(id, alias, 'owner', now()));
  });

  // #220: the owner approves one live pairing for this account, for up to an hour (default 15 minutes).
  app.post(`${BASE}/:id/pairing-grant`, async (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    const body = await readJson(c);
    if (body === TOO_LARGE) return tooLarge(c);
    const minutes = record(body) && body.minutes !== undefined ? body.minutes : 15;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 60) return c.json({ error: 'INVALID_INPUT' }, 400);
    const result = registry.grantPairing(id, 'owner', now(), minutes * 60_000);
    return result.ok ? c.json({ grant: result.value }) : answer(c, result);
  });

  app.post(`${BASE}/:id/default`, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    return answer(c, registry.setDefault(id, 'owner', now()));
  });

  app.post(`${BASE}/:id/resume`, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    return answer(c, registry.resume(id, 'owner', now()));
  });

  app.post(`${BASE}/:id/delete`, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    if (id === deps.currentAccountId) return c.json({ error: 'CURRENT_ACCOUNT' }, 409);
    return answer(c, registry.requestDelete(id, 'owner', now()));
  });

  app.post(`${BASE}/:id/confirm-delete`, (c) => {
    const registry = guard(c);
    if (registry instanceof Response) return registry;
    const id = idOf(c);
    if (!id) return c.json({ error: 'INVALID_REQUEST' }, 400);
    const account = registry.get(id);
    if (!account) return c.json({ error: 'ACCOUNT_NOT_FOUND' }, 404);
    if (account.status === 'pending_delete' && (exists(account.dataDir) || exists(account.sessionDir))) {
      return c.json({ error: 'DIRECTORIES_PRESENT' }, 409);
    }
    return answer(c, registry.confirmDeleted(id, 'owner', now()));
  });
}

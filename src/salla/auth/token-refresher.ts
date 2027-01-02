/**
 * Valid Salla access tokens for each merchant (docs/salla/02 §4.3).
 *
 * A token is refreshed 5 minutes before it expires, or at once after Salla answers 401. Salla's
 * refresh tokens work once and a second use, even a parallel one, revokes every token of the store,
 * so a refresh is fenced twice: concurrent callers in this process share one in-flight promise per
 * merchant, and a lease row in the control plane keeps a second process out. The HTTP exchange and
 * the rotated-pair bookkeeping reuse the connector's token lineage (#1047); the rotated pair is
 * sealed into `salla_tenants` before it is used. A refused refresh marks the tenant
 * `reauth_required`, which pauses its outbound work until the merchant reconnects.
 */
import { randomUUID } from 'node:crypto';
import { createSallaTokenSource, SallaRefreshRefusedError } from '../../mcp/commerce/salla-oauth';
import type { SallaControlStore } from '../db/repository';

export const REFRESH_SKEW_MS = 5 * 60_000;
const LEASE_TTL_MS = 30_000;

export class SallaTenantUnavailableError extends Error {
  constructor(readonly reason: 'unknown_tenant' | 'revoked' | 'reauth_required') {
    super(`Salla tenant has no usable tokens (${reason})`);
    this.name = 'SallaTenantUnavailableError';
  }
}

/** Another process is refreshing this merchant's token; try again shortly. */
export class SallaRefreshBusyError extends Error {
  constructor() {
    super('Salla token refresh is already running in another process');
    this.name = 'SallaRefreshBusyError';
  }
}

export interface SallaTokenRefresherDeps {
  store: SallaControlStore;
  clientId: string;
  clientSecret: string;
  fetch: typeof fetch;
  now?: () => number;
  /** Names this process in the lease table. */
  holder?: string;
}

export class SallaTokenRefresher {
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly now: () => number;
  private readonly holder: string;

  constructor(private readonly deps: SallaTokenRefresherDeps) {
    this.now = deps.now ?? Date.now;
    this.holder = deps.holder ?? `salla-${randomUUID()}`;
  }

  /** A token that is valid for at least the next 5 minutes, refreshed when it is not. */
  getValidAccessToken(merchantId: string): Promise<string> {
    return this.run(merchantId, false);
  }

  /** Refreshes now, for a call Salla just refused with 401. */
  refresh(merchantId: string): Promise<string> {
    return this.run(merchantId, true);
  }

  private run(merchantId: string, force: boolean): Promise<string> {
    const running = this.inflight.get(merchantId);
    if (running) return running;
    const work = this.resolve(merchantId, force).finally(() => this.inflight.delete(merchantId));
    this.inflight.set(merchantId, work);
    return work;
  }

  private async resolve(merchantId: string, force: boolean): Promise<string> {
    const { store } = this.deps;
    if (store.getTenant(merchantId)?.subscriptionStatus === 'reauth_required') throw new SallaTenantUnavailableError('reauth_required');
    const read = store.readTokens(merchantId);
    if (read.state !== 'ok') throw new SallaTenantUnavailableError(read.state);
    if (!force && this.now() < read.tokens.expiresAtMs - REFRESH_SKEW_MS) return read.tokens.accessToken;
    if (!store.refreshLeases.acquire(merchantId, this.holder, this.now(), LEASE_TTL_MS)) throw new SallaRefreshBusyError();
    try {
      // Read again under the lease: another process may have rotated the pair just before.
      const fresh = store.readTokens(merchantId);
      if (fresh.state !== 'ok') throw new SallaTenantUnavailableError(fresh.state);
      if (fresh.tokens.refreshToken !== read.tokens.refreshToken && this.now() < fresh.tokens.expiresAtMs - REFRESH_SKEW_MS) {
        return fresh.tokens.accessToken;
      }
      return await this.mint(merchantId, fresh.tokens.refreshToken, fresh.generation);
    } finally {
      store.refreshLeases.release(merchantId, this.holder);
    }
  }

  /**
   * Trades `refreshToken` for a new pair, saved only while the tenant is still on the authorization
   * `generation` it was read under. When an uninstall or a re-authorization lands mid-flight, the
   * minted pair is dropped and the current authorization's token is used instead.
   */
  private async mint(merchantId: string, refreshToken: string, generation: number): Promise<string> {
    const { store } = this.deps;
    let saved = false;
    const source = createSallaTokenSource(
      { clientId: this.deps.clientId, clientSecret: this.deps.clientSecret, refreshToken },
      {
        fetch: this.deps.fetch,
        now: this.now,
        persistKey: `salla-tenant:${merchantId}`,
        persist: (config) => {
          saved = store.saveRotatedTokens(merchantId, {
            accessToken: config.accessToken, refreshToken: config.refreshToken, expiresAtMs: Number(config.accessTokenExpiresAt),
          }, generation, this.now());
        },
      },
    );
    source.invalidate();
    try {
      const token = await source.token();
      return saved ? token : this.currentAuthorizationToken(merchantId);
    } catch (error) {
      if (error instanceof SallaRefreshRefusedError) {
        store.setSubscription(merchantId, 'reauth_required', undefined, this.now());
        throw new SallaTenantUnavailableError('reauth_required');
      }
      throw error;
    }
  }

  private currentAuthorizationToken(merchantId: string): string {
    const current = this.deps.store.readTokens(merchantId);
    if (current.state !== 'ok') throw new SallaTenantUnavailableError(current.state);
    return current.tokens.accessToken;
  }
}

/**
 * #206 slice 2 (decision 4A): opaque, scope-bound cursors for MCP `tools/list`.
 *
 * A cursor carries a position and a fingerprint of the session's scope (its principal kind and the
 * exact names it may see), signed with a key that lives only in this server instance. A cursor that
 * is malformed, signed elsewhere, minted under a different scope or catalog, or points past the end
 * is refused with a typed reason and no partial page. Whether listing pages at all is a separate
 * setting, off by default per the #207 benchmark verdict (docs/architecture/discovery-baseline-207.md),
 * so with paging off every presented cursor is refused.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type DiscoveryCursorRejection = 'malformed' | 'foreign' | 'scope_changed' | 'out_of_range' | 'paging_off';

export class DiscoveryCursorError extends Error {
  constructor(readonly reason: DiscoveryCursorRejection) {
    super(`Invalid cursor (${reason})`);
    this.name = 'DiscoveryCursorError';
  }
}

/** The scope a listing was produced under: who is asking, and exactly what they may see. */
export function discoveryScopeFingerprint(principalKind: string, visibleNames: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([principalKind, visibleNames.toSorted()])).digest('base64url');
}

export interface DiscoveryPage<T> {
  items: T[];
  nextCursor?: string;
}

export function createDiscoveryPager(options: { pageSize?: number; secret?: Buffer } = {}) {
  const secret = options.secret ?? randomBytes(32);
  const pageSize = options.pageSize !== undefined && Number.isSafeInteger(options.pageSize) && options.pageSize > 0
    ? options.pageSize : undefined;
  const sign = (body: string) => createHmac('sha256', secret).update(body).digest('base64url');

  const encode = (offset: number, scope: string): string => {
    const body = Buffer.from(JSON.stringify({ o: offset, s: scope })).toString('base64url');
    return `${body}.${sign(body)}`;
  };

  const decode = (cursor: string, scope: string, total: number): number => {
    const match = /^([A-Za-z0-9_-]{1,512})[.]([A-Za-z0-9_-]{43})$/.exec(cursor);
    if (!match?.[1] || !match[2]) throw new DiscoveryCursorError('malformed');
    const expected = Buffer.from(sign(match[1]));
    const given = Buffer.from(match[2]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new DiscoveryCursorError('foreign');
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    } catch {
      throw new DiscoveryCursorError('malformed');
    }
    const offset: unknown = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'o') : undefined;
    const minted: unknown = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 's') : undefined;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || typeof minted !== 'string') throw new DiscoveryCursorError('malformed');
    if (minted !== scope) throw new DiscoveryCursorError('scope_changed');
    if (offset <= 0 || offset >= total) throw new DiscoveryCursorError('out_of_range');
    return offset;
  };

  return {
    pageSize,
    /** One page of an already scope-filtered listing; throws DiscoveryCursorError for a bad cursor. */
    page<T>(items: readonly T[], scope: string, cursor: string | undefined): DiscoveryPage<T> {
      if (cursor !== undefined && pageSize === undefined) throw new DiscoveryCursorError('paging_off');
      if (pageSize === undefined) return { items: [...items] };
      const offset = cursor === undefined ? 0 : decode(cursor, scope, items.length);
      const end = offset + pageSize;
      return {
        items: items.slice(offset, end),
        ...(end < items.length ? { nextCursor: encode(end, scope) } : {}),
      };
    },
  };
}

/** `MCP_TOOLS_PAGE_SIZE`: a positive integer turns paging on; anything else leaves it off. */
export function resolveToolsPageSize(raw: string | undefined): number | undefined {
  if (!raw || !/^\d{1,4}$/.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  return value > 0 ? value : undefined;
}

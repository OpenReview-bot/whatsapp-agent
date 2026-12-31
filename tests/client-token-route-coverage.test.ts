import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clientTokenScopeFor, clientTokenSegmentClassified } from '../src/security/client-token-scopes';

const LISTING = join(import.meta.dir, '..', 'docs', 'architecture', 'interfaces', 'http-routes.txt');

/** Every `METHOD /path` registered under src/, as the generated listing records it. */
function listedRoutes(): Array<{ method: string; path: string }> {
  return readFileSync(LISTING, 'utf8').split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => {
      const [method = '', path = ''] = line.trim().split(/\s+/);
      return { method, path };
    });
}

describe('client token route coverage (#1112)', () => {
  test('the route listing is not empty, so the check below cannot pass by reading nothing', () => {
    expect(listedRoutes().filter((route) => route.path.startsWith('/api/')).length).toBeGreaterThan(100);
  });

  test('every dashboard route has an explicit client-token decision', () => {
    const unclassified = listedRoutes()
      .filter((route) => route.path.startsWith('/api/'))
      .map((route) => route.path.split('/')[2] ?? '')
      // `/api/*` is the catch-all middleware, not a route a request is answered by.
      .filter((segment) => segment !== '*' && !clientTokenSegmentClassified(segment));
    expect([...new Set(unclassified)]).toEqual([]);
  });

  test('routes outside /api/ never accept a client token', () => {
    for (const route of listedRoutes().filter((entry) => !entry.path.startsWith('/api/'))) {
      expect(clientTokenScopeFor(route.method, route.path)).toBeNull();
    }
  });

  test('an unclassified segment fails closed', () => {
    expect(clientTokenSegmentClassified('brand-new-surface')).toBe(false);
    expect(clientTokenScopeFor('GET', '/api/brand-new-surface')).toBeNull();
  });
});

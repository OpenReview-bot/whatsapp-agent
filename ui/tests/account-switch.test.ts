import { describe, expect, it } from 'bun:test';
import { accountSwitched, fetchCurrentAccountId } from '../src/account-switch';

/** #219 (AC-24): an account switch behind the dashboard clears stale content. */

const A = 'acct_11111111-1111-4111-8111-111111111111';
const B = 'acct_22222222-2222-4222-8222-222222222222';
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const sender = (response: Response | Error) => () => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response));

describe('account switch guard (#219)', () => {
  it('counts a change of account as a switch, and the first answer as no switch', () => {
    expect(accountSwitched(undefined, A)).toBe(false);
    expect(accountSwitched(A, A)).toBe(false);
    expect(accountSwitched(A, B)).toBe(true);
    expect(accountSwitched(null, A)).toBe(true);
    expect(accountSwitched(A, null)).toBe(true);
    expect(accountSwitched(null, null)).toBe(false);
  });

  it('reads the served account, null for an unbound runtime, and unknown on any doubt', async () => {
    expect(await fetchCurrentAccountId(sender(json({ account: { id: A, alias: 'sales' } })))).toBe(A);
    expect(await fetchCurrentAccountId(sender(json({ account: null })))).toBeNull();
    expect(await fetchCurrentAccountId(sender(json({ account: { id: '../x' } })))).toBeUndefined();
    expect(await fetchCurrentAccountId(sender(json({ error: 'OWNER_AUTH_REQUIRED' }, 401)))).toBeUndefined();
    expect(await fetchCurrentAccountId(sender(new Error('offline')))).toBeUndefined();
  });
});

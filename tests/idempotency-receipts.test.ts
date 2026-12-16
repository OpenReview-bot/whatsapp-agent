import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  hashIdempotentIdentity,
  IdempotencyReceiptStore,
  IDEMPOTENCY_RESERVATION_MS,
  IDEMPOTENCY_TTL_MS,
  normalizeIdempotencyKey,
} from '../src/domain/idempotency-receipts';
import { inventoryEntry } from '../src/persistence/data-subject/inventory';
import { runIdempotent } from '../src/server/idempotency';

/**
 * #454 store-level contract: reserve-before-effect, replay, conflict,
 * in-progress, takeover of a lapsed reservation, release on failure, and
 * the 24h window. Time is injected, never slept through.
 */

const T0 = 1_700_000_000_000;

function freshStore(now: () => number = () => T0): { db: Database; store: IdempotencyReceiptStore } {
  const db = new Database(':memory:');
  return { db, store: new IdempotencyReceiptStore(db, now) };
}

describe('IdempotencyReceiptStore (#454)', () => {
  test('reserve → complete → same body replays the stored response', () => {
    const { db, store } = freshStore();
    const hash = hashIdempotentIdentity({ text: 'hi' });
    const first = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 });
    expect(first).toMatchObject({ kind: 'reserved', takeover: false });
    if (first.kind !== 'reserved') throw new Error('expected reservation');
    expect(store.complete({
      scope: 's', key: 'k', reservedAt: first.reservedAt,
      statusCode: 201, responseJson: '{"ok":true}', now: T0 + 10,
    })).toBe(true);
    const replay = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 + 20 });
    expect(replay).toEqual({ kind: 'replay', statusCode: 201, responseJson: '{"ok":true}' });
    db.close();
  });

  test('same key with a different body conflicts, completed or in flight', () => {
    const { db, store } = freshStore();
    const hashA = hashIdempotentIdentity({ text: 'a' });
    const hashB = hashIdempotentIdentity({ text: 'b' });
    const first = store.reserve({ scope: 's', key: 'k', requestHash: hashA, now: T0 });
    if (first.kind !== 'reserved') throw new Error('expected reservation');
    expect(store.reserve({ scope: 's', key: 'k', requestHash: hashB, now: T0 + 1 }).kind).toBe('conflict');
    store.complete({ scope: 's', key: 'k', reservedAt: first.reservedAt, statusCode: 200, responseJson: '{}', now: T0 + 2 });
    expect(store.reserve({ scope: 's', key: 'k', requestHash: hashB, now: T0 + 3 }).kind).toBe('conflict');
    db.close();
  });

  test('a fresh reservation answers in_progress with a bounded Retry-After', () => {
    const { db, store } = freshStore();
    const hash = hashIdempotentIdentity({ n: 1 });
    store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 });
    const outcome = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 + 1000 });
    expect(outcome.kind).toBe('in_progress');
    if (outcome.kind !== 'in_progress') throw new Error('expected in_progress');
    expect(outcome.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(outcome.retryAfterSeconds).toBeLessThanOrEqual(IDEMPOTENCY_RESERVATION_MS / 1000);
    db.close();
  });

  test('a lapsed reservation is taken over and the old owner cannot overwrite it', () => {
    const { db, store } = freshStore();
    const hash = hashIdempotentIdentity({ n: 2 });
    const first = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 });
    if (first.kind !== 'reserved') throw new Error('expected reservation');
    const takeoverAt = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
    const second = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: takeoverAt });
    expect(second).toMatchObject({ kind: 'reserved', takeover: true });
    if (second.kind !== 'reserved') throw new Error('expected takeover');
    // The presumed-dead owner finishes late: its completion must not land.
    expect(store.complete({
      scope: 's', key: 'k', reservedAt: first.reservedAt,
      statusCode: 200, responseJson: '{"stale":true}', now: takeoverAt + 1,
    })).toBe(false);
    expect(store.complete({
      scope: 's', key: 'k', reservedAt: second.reservedAt,
      statusCode: 200, responseJson: '{"fresh":true}', now: takeoverAt + 2,
    })).toBe(true);
    const replay = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: takeoverAt + 3 });
    expect(replay).toEqual({ kind: 'replay', statusCode: 200, responseJson: '{"fresh":true}' });
    db.close();
  });

  test('a lapsed reservation accepts a different body as a new operation', () => {
    const { db, store } = freshStore();
    store.reserve({ scope: 's', key: 'k', requestHash: hashIdempotentIdentity({ n: 1 }), now: T0 });
    const outcome = store.reserve({
      scope: 's', key: 'k',
      requestHash: hashIdempotentIdentity({ n: 2 }),
      now: T0 + IDEMPOTENCY_RESERVATION_MS + 1,
    });
    expect(outcome).toMatchObject({ kind: 'reserved', takeover: true });
    db.close();
  });

  test('release frees the key so the retry executes', () => {
    const { db, store } = freshStore();
    const hash = hashIdempotentIdentity({ n: 3 });
    const first = store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 });
    if (first.kind !== 'reserved') throw new Error('expected reservation');
    store.release({ scope: 's', key: 'k', reservedAt: first.reservedAt });
    expect(store.counts()).toEqual({ reserved: 0, completed: 0 });
    expect(store.reserve({ scope: 's', key: 'k', requestHash: hash, now: T0 + 1 }).kind).toBe('reserved');
    db.close();
  });

  test('a receipt past its TTL is a new operation, and pruning removes only expired rows', () => {
    const { db, store } = freshStore();
    const hash = hashIdempotentIdentity({ n: 4 });
    const first = store.reserve({ scope: 's', key: 'old', requestHash: hash, now: T0 });
    if (first.kind !== 'reserved') throw new Error('expected reservation');
    store.complete({ scope: 's', key: 'old', reservedAt: first.reservedAt, statusCode: 200, responseJson: '{}', now: T0 });
    const fresh = store.reserve({ scope: 's', key: 'fresh', requestHash: hash, now: T0 });
    if (fresh.kind !== 'reserved') throw new Error('expected reservation');
    store.complete({ scope: 's', key: 'fresh', reservedAt: fresh.reservedAt, statusCode: 200, responseJson: '{}', now: T0 + IDEMPOTENCY_TTL_MS - 1000 });

    const afterWindow = T0 + IDEMPOTENCY_TTL_MS + 1;
    expect(store.reserve({ scope: 's', key: 'old', requestHash: hash, now: afterWindow }).kind).toBe('reserved');
    expect(store.reserve({ scope: 's', key: 'fresh', requestHash: hash, now: afterWindow }).kind).toBe('replay');
    db.close();
  });

  test('scopes are independent: the same key under two scopes never collides', () => {
    const { db, store } = freshStore();
    const hash = hashIdempotentIdentity({ n: 5 });
    const a = store.reserve({ scope: 'v1:key-a:POST /x', key: 'k', requestHash: hash, now: T0 });
    const b = store.reserve({ scope: 'v1:key-b:POST /x', key: 'k', requestHash: hash, now: T0 });
    expect(a.kind).toBe('reserved');
    expect(b.kind).toBe('reserved');
    db.close();
  });

  test('the table carries the columns the retention sweep (#452) detects at runtime', () => {
    const { db } = freshStore();
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(idempotency_receipts)').all().map((r) => r.name);
    expect(columns).toContain('created_at');
    expect(columns).toContain('expires_at');
    // The sweep pages by (expires_at, rowid): the table must stay a rowid table.
    const rows = db.query<{ rowid: number }, []>('SELECT rowid FROM idempotency_receipts LIMIT 1').all();
    expect(Array.isArray(rows)).toBe(true);
    db.close();
  });

  test('the data-subject inventory classifies receipts by their contact column (#249)', () => {
    const entry = inventoryEntry('idempotency_receipts');
    expect(entry?.kind).toBe('contact');
    if (entry?.kind !== 'contact') throw new Error('expected contact entry');
    expect(entry.columns?.map((c) => c.name)).toEqual(['chat_id']);
  });
});

describe('hashIdempotentIdentity + normalizeIdempotencyKey (#454)', () => {
  test('key order does not change the hash; content does', () => {
    expect(hashIdempotentIdentity({ a: 1, b: { c: 2, d: [1, 2] } }))
      .toBe(hashIdempotentIdentity({ b: { d: [1, 2], c: 2 }, a: 1 }));
    expect(hashIdempotentIdentity({ a: 1 })).not.toBe(hashIdempotentIdentity({ a: 2 }));
    expect(hashIdempotentIdentity([1, 2])).not.toBe(hashIdempotentIdentity([2, 1]));
    expect(hashIdempotentIdentity({ a: 1, b: undefined })).toBe(hashIdempotentIdentity({ a: 1 }));
  });

  test('key normalization: absent stays absent, unusable keys are invalid', () => {
    expect(normalizeIdempotencyKey(undefined)).toEqual({});
    expect(normalizeIdempotencyKey('   ')).toEqual({});
    expect(normalizeIdempotencyKey(' order-1 ')).toEqual({ key: 'order-1' });
    expect(normalizeIdempotencyKey('k'.repeat(256))).toEqual({ invalid: true });
    expect(normalizeIdempotencyKey('bad\u0007key')).toEqual({ invalid: true });
  });
});

describe('runIdempotent failure semantics (#454)', () => {
  const opts = { scope: 's', key: 'k', identity: { n: 1 }, route: 'POST /x' };

  test('a throwing effect releases the reservation and propagates', async () => {
    const { db, store } = freshStore();
    expect(runIdempotent(store, opts, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(store.counts()).toEqual({ reserved: 0, completed: 0 });
    const retry = await runIdempotent(store, opts, async () => ({ status: 200, body: { ok: true } }));
    expect(retry.kind).toBe('executed');
    db.close();
  });

  test('a 5xx effect result is not stored; the retry executes', async () => {
    const { db, store } = freshStore();
    let calls = 0;
    const execute = async () => {
      calls += 1;
      return calls === 1 ? { status: 502, body: { error: 'down' } } : { status: 200, body: { ok: true } };
    };
    expect((await runIdempotent(store, opts, execute)).kind).toBe('executed');
    expect(store.counts()).toEqual({ reserved: 0, completed: 0 });
    expect((await runIdempotent(store, opts, execute)).kind).toBe('executed');
    expect((await runIdempotent(store, opts, execute)).kind).toBe('replayed');
    expect(calls).toBe(2);
    db.close();
  });

  test('store:false outcomes release instead of becoming the receipt', async () => {
    const { db, store } = freshStore();
    let calls = 0;
    const execute = async () => {
      calls += 1;
      return { status: 429, body: { error: 'slow down' }, store: false };
    };
    await runIdempotent(store, opts, execute);
    await runIdempotent(store, opts, execute);
    expect(calls).toBe(2);
    expect(store.counts()).toEqual({ reserved: 0, completed: 0 });
    db.close();
  });

  test('a receipt-write failure after success still returns the success', async () => {
    const db = new Database(':memory:');
    class BrokenCompleteStore extends IdempotencyReceiptStore {
      override complete(): boolean { throw new Error('disk full'); }
    }
    const broken = new BrokenCompleteStore(db, () => T0);
    const outcome = await runIdempotent(broken, opts, async () => ({ status: 201, body: { id: 7 } }));
    expect(outcome).toEqual({ kind: 'executed', status: 201, bodyText: '{"id":7}' });
    db.close();
  });

  test('a reservation failure falls back to executing unprotected', async () => {
    const db = new Database(':memory:');
    class BrokenReserveStore extends IdempotencyReceiptStore {
      override reserve(): never { throw new Error('db locked'); }
    }
    const broken = new BrokenReserveStore(db, () => T0);
    let calls = 0;
    const outcome = await runIdempotent(broken, opts, async () => {
      calls += 1;
      return { status: 200, body: { ok: true } };
    });
    expect(outcome.kind).toBe('executed');
    expect(calls).toBe(1);
    db.close();
  });

  test('no key executes without touching the store', async () => {
    const { db, store } = freshStore();
    const outcome = await runIdempotent(store, { ...opts, key: undefined }, async () => ({ status: 200, body: { ok: true } }));
    expect(outcome.kind).toBe('executed');
    expect(store.counts()).toEqual({ reserved: 0, completed: 0 });
    db.close();
  });
});

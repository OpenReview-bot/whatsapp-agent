import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { registerOwnerAttributionReport } from '../src/attribution/owner-report';
import { campaignRevenue } from '../src/attribution';
import {
  AttributionStore, SUPPRESSION_DEFER_MS, createOptOutSuppressionChecker, flushConversions,
  planConversion, platformWindowsFromEnv, syncConversions,
  type AttributionOrigin, type ConversionSender, type PlannedConversion, type SuppressionChecker,
} from '../src/attribution';

/**
 * #463 slice (a): a conversion must never reach an ad platform for a contact who opted out,
 * and a click older than the platform's window must never be reported as if it were fresh.
 * The checks run twice on purpose - once when the conversion is planned and once, with
 * authority, when it is about to be sent - because an opt-out can land between the two.
 */

const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 19, 9, 0);

function origin(overrides: Partial<AttributionOrigin> = {}): AttributionOrigin {
  return { platform: 'meta', clickId: 'clid-1', sourceId: '1202', sourceType: 'ad', capturedAt: T0, proofHash: 'x'.repeat(64), ...overrides };
}

function store(): AttributionStore {
  return new AttributionStore({ dbPath: ':memory:' });
}

function plannedAt(now: number, overrides: Partial<AttributionOrigin> = {}): PlannedConversion {
  const planned = planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(overrides), now });
  if (!('plan' in planned)) throw new Error(`expected a plan, got ${JSON.stringify(planned)}`);
  return planned.plan;
}

const clear: SuppressionChecker = () => 'clear';
const suppressed: SuppressionChecker = () => 'suppressed';
const unknown: SuppressionChecker = () => 'unknown';

function recordingSender(sent: PlannedConversion[]): ConversionSender {
  return { send: async (conversion) => { sent.push(conversion); return { ok: true }; } };
}

describe('#463 the opt-out suppression checker', () => {
  test('either opt-out source suppresses, and both silent sources clear', () => {
    const byBroadcast = createOptOutSuppressionChecker({
      isBroadcastOptedOut: (chatId) => chatId === CHAT,
      isFollowUpOptedOut: () => false,
    });
    expect(byBroadcast(BRAND, CHAT)).toBe('suppressed');
    expect(byBroadcast(BRAND, 'other@s.whatsapp.net')).toBe('clear');

    const byFollowUp = createOptOutSuppressionChecker({
      isBroadcastOptedOut: () => false,
      isFollowUpOptedOut: (brandId, contactId) => brandId === BRAND && contactId === CHAT,
    });
    expect(byFollowUp(BRAND, CHAT)).toBe('suppressed');
  });

  test('a follow-up opt-out recorded under the directory contact id still suppresses the chat', () => {
    const checker = createOptOutSuppressionChecker({
      isBroadcastOptedOut: () => false,
      isFollowUpOptedOut: (_brandId, contactId) => contactId === 'contact-9',
      resolveContactId: () => 'contact-9',
    });
    expect(checker(BRAND, CHAT)).toBe('suppressed');
  });

  test('a source that throws makes the verdict unknown, never clear', () => {
    const throwing = createOptOutSuppressionChecker({
      isBroadcastOptedOut: () => { throw new Error('store unavailable'); },
      isFollowUpOptedOut: () => false,
    });
    expect(throwing(BRAND, CHAT)).toBe('unknown');
  });

  test('a throwing source does not hide a suppression the other source can prove', () => {
    const checker = createOptOutSuppressionChecker({
      isBroadcastOptedOut: () => { throw new Error('store unavailable'); },
      isFollowUpOptedOut: () => true,
    });
    expect(checker(BRAND, CHAT)).toBe('suppressed');
  });

  test('with no source wired the verdict is unknown, so sending fails closed', () => {
    expect(createOptOutSuppressionChecker({})(BRAND, CHAT)).toBe('unknown');
  });
});

describe('#463 click-age expiry at planning', () => {
  test('a Meta click is reportable through its seventh day and expired after it', () => {
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), now: T0 + 7 * DAY }))
      .toMatchObject({ plan: { clickCapturedAt: T0 } });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), now: T0 + 7 * DAY + 1 }))
      .toEqual({ skipped: 'click_expired' });
  });

  test('a Google click keeps its ninety-day window', () => {
    const google = origin({ platform: 'google', clickId: 'gclid-1' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: google, now: T0 + 90 * DAY }))
      .toMatchObject({ plan: { platform: 'google' } });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: google, now: T0 + 90 * DAY + 1 }))
      .toEqual({ skipped: 'click_expired' });
  });

  test('an opted-out contact plans nothing, and an unknown verdict plans nothing either', () => {
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), now: T0, suppression: 'suppressed' }))
      .toEqual({ skipped: 'opted_out' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), now: T0, suppression: 'unknown' }))
      .toEqual({ skipped: 'suppression_unknown' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), now: T0, suppression: 'clear' }))
      .toMatchObject({ plan: { eventName: 'Purchase' } });
  });

  test('the plan carries the click capture time so the ledger can judge age later', () => {
    expect(plannedAt(T0 + DAY).clickCapturedAt).toBe(T0);
  });
});

describe('#463 platform windows from the environment', () => {
  test('defaults are the platform maxima: Meta seven days, Google ninety', () => {
    const windows = platformWindowsFromEnv({});
    expect(windows.meta.clickWindowMs).toBe(7 * DAY);
    expect(windows.meta.sendWindowMs).toBe(7 * DAY);
    expect(windows.google.clickWindowMs).toBe(90 * DAY);
    expect(windows.google.sendWindowMs).toBe(90 * DAY);
  });

  test('an owner may shorten a window but never stretch it past the platform maximum', () => {
    const windows = platformWindowsFromEnv({
      WA_ATTRIBUTION_META_CLICK_WINDOW_DAYS: '3',
      WA_ATTRIBUTION_META_SEND_WINDOW_DAYS: '30',
      WA_ATTRIBUTION_GOOGLE_CLICK_WINDOW_DAYS: 'not-a-number',
      WA_ATTRIBUTION_GOOGLE_SEND_WINDOW_DAYS: '-5',
    });
    expect(windows.meta.clickWindowMs).toBe(3 * DAY);
    expect(windows.meta.sendWindowMs).toBe(7 * DAY);
    expect(windows.google.clickWindowMs).toBe(90 * DAY);
    expect(windows.google.sendWindowMs).toBe(90 * DAY);
  });

  test('a shortened window is what planning enforces', () => {
    const windows = platformWindowsFromEnv({ WA_ATTRIBUTION_META_CLICK_WINDOW_DAYS: '3' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), now: T0 + 4 * DAY, windows }))
      .toEqual({ skipped: 'click_expired' });
  });
});

describe('#463 the flush-time gate', () => {
  test('an opt-out that lands after capture suppresses the queued conversion at flush', async () => {
    const s = store();
    try {
      s.enqueueConversion(plannedAt(T0), T0);
      const sent: PlannedConversion[] = [];
      const result = await flushConversions(s, recordingSender(sent), T0 + DAY, 25, { suppression: suppressed });
      expect(result).toMatchObject({ sent: 0, suppressed: 1, expired: 0, deferred: 0 });
      expect(sent).toEqual([]);
      const [row] = s.listConversions(BRAND);
      expect(row).toMatchObject({ state: 'suppressed', attempts: 0, suppressionReason: 'opted_out' });
      // Terminal: never offered again, however far in the future the flush runs.
      expect(s.dueConversions(T0 + 365 * DAY)).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('an unknown verdict defers without spending a retry attempt', async () => {
    const s = store();
    try {
      s.enqueueConversion(plannedAt(T0), T0);
      const sent: PlannedConversion[] = [];
      const result = await flushConversions(s, recordingSender(sent), T0, 25, { suppression: unknown });
      expect(result).toMatchObject({ sent: 0, deferred: 1, suppressed: 0, expired: 0 });
      expect(sent).toEqual([]);
      const [row] = s.listConversions(BRAND);
      expect(row).toMatchObject({ state: 'pending', attempts: 0 });
      expect(s.dueConversions(T0 + SUPPRESSION_DEFER_MS - 1)).toEqual([]);
      expect(s.dueConversions(T0 + SUPPRESSION_DEFER_MS)).toHaveLength(1);
      // Once the verdict clears, the same conversion sends with its attempt budget intact.
      const cleared = await flushConversions(s, recordingSender(sent), T0 + SUPPRESSION_DEFER_MS, 25, { suppression: clear });
      expect(cleared).toMatchObject({ sent: 1 });
      expect(s.listConversions(BRAND)[0]).toMatchObject({ state: 'sent', attempts: 0 });
    } finally {
      s.close();
    }
  });

  test('a conversion enqueued fresh but flushed after the send window expires instead of sending', async () => {
    const s = store();
    try {
      s.enqueueConversion(plannedAt(T0 + 6 * DAY), T0 + 6 * DAY);
      const sent: PlannedConversion[] = [];
      const result = await flushConversions(s, recordingSender(sent), T0 + 7 * DAY + 1, 25, { suppression: clear });
      expect(result).toMatchObject({ sent: 0, expired: 1, suppressed: 0 });
      expect(sent).toEqual([]);
      expect(s.listConversions(BRAND)[0]).toMatchObject({ state: 'suppressed', suppressionReason: 'click_expired' });
    } finally {
      s.close();
    }
  });

  test('a clear, fresh conversion still sends exactly as before', async () => {
    const s = store();
    try {
      s.enqueueConversion(plannedAt(T0), T0);
      const sent: PlannedConversion[] = [];
      expect(await flushConversions(s, recordingSender(sent), T0 + DAY, 25, { suppression: clear }))
        .toEqual({ sent: 1, failed: 0, dead: 0, suppressed: 0, expired: 0, deferred: 0 });
      expect(sent[0]?.clickId).toBe('clid-1');
    } finally {
      s.close();
    }
  });
});

describe('#463 legacy rows written before the click time was stored', () => {
  test('a row with no stored click time falls back to the origin capture time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-attr-legacy-'));
    const dbPath = join(dir, 'attribution.db');
    try {
      const s = new AttributionStore({ dbPath });
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: T0 });
      s.enqueueConversion(plannedAt(T0), T0);
      s.close();
      // Simulate the pre-v4 ledger: the conversion row exists, its click time does not.
      const raw = new Database(dbPath);
      raw.run('UPDATE attribution_conversions SET click_captured_at = NULL');
      raw.close();

      const reopened = new AttributionStore({ dbPath });
      try {
        const sent: PlannedConversion[] = [];
        const result = await flushConversions(reopened, recordingSender(sent), T0 + 7 * DAY + 1, 25, { suppression: clear });
        expect(result).toMatchObject({ sent: 0, expired: 1 });
        expect(sent).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a legacy row whose origin is gone cannot prove its click age and does not send', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-attr-legacy-'));
    const dbPath = join(dir, 'attribution.db');
    try {
      const s = new AttributionStore({ dbPath });
      s.enqueueConversion(plannedAt(T0), T0);
      s.close();
      const raw = new Database(dbPath);
      raw.run('UPDATE attribution_conversions SET click_captured_at = NULL');
      raw.close();

      const reopened = new AttributionStore({ dbPath });
      try {
        const sent: PlannedConversion[] = [];
        const result = await flushConversions(reopened, recordingSender(sent), T0 + DAY, 25, { suppression: clear });
        expect(result).toMatchObject({ sent: 0, expired: 1 });
        expect(sent).toEqual([]);
        expect(reopened.listConversions(BRAND)[0]).toMatchObject({ state: 'suppressed', suppressionReason: 'click_age_unknown' });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#463 suppression at sync', () => {
  test('sync plans nothing for an opted-out deal and counts the skip', () => {
    const s = store();
    try {
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: T0 });
      const result = syncConversions(
        s, [{ brandId: BRAND, chatId: CHAT, stage: 'post_sale' }], undefined, { now: T0 + DAY, suppression: suppressed }
      );
      expect(result.planned).toBe(0);
      expect(result.skipped.opted_out).toBe(1);
      expect(s.listConversions(BRAND)).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('an opt-out after enqueue purges the queued conversion on the next sync', () => {
    const s = store();
    try {
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: T0 });
      const deals = [{ brandId: BRAND, chatId: CHAT, stage: 'post_sale' }];
      expect(syncConversions(s, deals, undefined, { now: T0, suppression: clear }).planned).toBe(1);
      const purged = syncConversions(s, deals, undefined, { now: T0 + DAY, suppression: suppressed });
      expect(purged.purged).toBe(1);
      expect(s.listConversions(BRAND)[0]).toMatchObject({ state: 'suppressed', suppressionReason: 'opted_out' });
      expect(s.dueConversions(T0 + 365 * DAY)).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('sync counts an expired click instead of enqueueing it', () => {
    const s = store();
    try {
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: T0 });
      const result = syncConversions(
        s, [{ brandId: BRAND, chatId: CHAT, stage: 'post_sale' }], undefined, { now: T0 + 8 * DAY, suppression: clear }
      );
      expect(result.planned).toBe(0);
      expect(result.skipped.click_expired).toBe(1);
      expect(s.listConversions(BRAND)).toEqual([]);
    } finally {
      s.close();
    }
  });

  test('an unknown verdict at sync enqueues nothing and purges nothing', () => {
    const s = store();
    try {
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: T0 });
      const deals = [{ brandId: BRAND, chatId: CHAT, stage: 'post_sale' }];
      expect(syncConversions(s, deals, undefined, { now: T0, suppression: clear }).planned).toBe(1);
      const result = syncConversions(s, deals, undefined, { now: T0 + DAY, suppression: unknown });
      expect(result.skipped.suppression_unknown).toBe(1);
      expect(result.purged).toBe(0);
      // The queued conversion survives: unknown defers judgement to the flush gate.
      expect(s.listConversions(BRAND)[0]).toMatchObject({ state: 'pending' });
    } finally {
      s.close();
    }
  });
});

describe('#463 the owner sees what suppression held back', () => {
  test('counts suppressed and expired conversions per brand, and the report carries them', async () => {
    const s = store();
    try {
      s.enqueueConversion(plannedAt(T0), T0);
      const other = planConversion({ brandId: BRAND, chatId: 'b@s.whatsapp.net', stage: 'post_sale', origin: origin(), now: T0 });
      if (!('plan' in other)) throw new Error('expected a plan');
      s.enqueueConversion(other.plan, T0);
      // The first flush suppresses the opted-out chat; the other conversion fails retryably
      // and stays queued, so the second flush meets it with an expired click.
      const flaky: ConversionSender = {
        send: async () => ({ ok: false, retryable: true, error: 'platform 503' }),
      };
      await flushConversions(s, flaky, T0 + DAY, 25, {
        suppression: (_brandId, chatId) => (chatId === CHAT ? 'suppressed' : 'clear'),
      });
      await flushConversions(s, recordingSender([]), T0 + 8 * DAY, 25, { suppression: clear });
      expect(s.conversionSuppressionCounts(BRAND)).toEqual({ optedOut: 1, clickExpired: 1, clickAgeUnknown: 0 });

      const app = new Hono();
      registerOwnerAttributionReport(app, {
        brandId: BRAND,
        read: () => campaignRevenue([], () => undefined),
        ledger: () => s.listConversions(BRAND),
        suppressionCounts: () => s.conversionSuppressionCounts(BRAND),
      }, () => true);
      const body: unknown = await (await app.request(`/api/sales/attribution/${BRAND}`)).json();
      expect(JSON.stringify(body)).toContain('"suppression":{"optedOut":1,"clickExpired":1,"clickAgeUnknown":0}');
    } finally {
      s.close();
    }
  });
});

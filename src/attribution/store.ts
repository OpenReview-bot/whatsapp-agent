import type { Database } from 'bun:sqlite';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import type {
  AttributionOrigin, AttributionPlatform, AttributionTouch, AttributionTouchInput,
  PendingClickCounts, PendingClickInput,
} from './types';
import type { PlannedConversion } from './conversions';
import type { DueConversion } from './outbox';

const RETENTION_MS = 30 * 86_400_000;

/** Why a conversion was held back instead of sent. Stored on the ledger row as the audit. */
export type ConversionSuppressionReason = 'opted_out' | 'click_expired' | 'click_age_unknown';

export interface ConversionSuppressionCounts {
  optedOut: number;
  clickExpired: number;
  clickAgeUnknown: number;
}

const PLATFORM_NAMES = new Set<string>(['meta', 'google', 'organic']);

const isPlatform = (value: unknown): value is AttributionPlatform =>
  typeof value === 'string' && PLATFORM_NAMES.has(value);

/** Narrows a driver row to plain fields without asserting a shape the driver did not promise. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('attribution row is not an object');
  return Object.fromEntries(Object.entries(value));
}

/** A touch that carries the platform's click id is the only kind that can own an origin. */
const claimsOrigin = (platform: AttributionPlatform): boolean => platform === 'meta' || platform === 'google';

// utmTerm/utmContent join the proof only when present, so touches stored before they
// existed keep verifying against the hash they were written with.
const proofFields = (input: AttributionTouchInput): string => JSON.stringify([
  input.brandId, input.chatId, input.platform, input.clickId ?? '', input.sourceUrl ?? '',
  input.sourceId ?? '', input.sourceType ?? '', input.utmSource ?? '', input.utmMedium ?? '',
  input.utmCampaign ?? '', input.capturedAt,
  ...(input.utmTerm || input.utmContent ? [input.utmTerm ?? '', input.utmContent ?? ''] : []),
]);

/** A pending funnel click binds within the same 30-day window touches are retained for. */
export const PENDING_CLICK_TTL_MS = RETENTION_MS;

// Crockford base32: no I/L/O/U, so a ref code survives being read aloud or retyped.
const REF_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const FUNNEL_REF_TOKEN_LENGTH = 26;

function newRefToken(): string {
  // 17 bytes = 136 bits, enough for 26 base32 characters (130 bits).
  const bytes = randomBytes(17);
  let token = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      token += REF_ALPHABET[(value >>> bits) & 31];
    }
  }
  return token.slice(0, FUNNEL_REF_TOKEN_LENGTH);
}

// Only the digest is stored: a leaked database must not hand out live ref tokens.
const hashRefToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/**
 * #463: first-touch attribution, captured at the moment the click arrives and never
 * rewritten afterwards. A partial unique index on (brand_id, chat_id) WHERE first_touch = 1
 * makes "first touch wins" a database rule, not a convention the code has to remember.
 */
export class AttributionStore {
  private readonly db: Database;
  private readonly secret: string;

  constructor({ dbPath = dataFilePath('attribution') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'attribution', [
      { version: 1, name: 'attribution-touches', up: (db) => {
        db.run('CREATE TABLE IF NOT EXISTS attribution_secret (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), secret TEXT NOT NULL)');
        db.query('INSERT OR IGNORE INTO attribution_secret (singleton, secret) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
        db.run(`
          CREATE TABLE IF NOT EXISTS attribution_touches (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            platform TEXT NOT NULL,
            click_id TEXT,
            source_url TEXT,
            source_id TEXT,
            source_type TEXT,
            utm_source TEXT,
            utm_medium TEXT,
            utm_campaign TEXT,
            captured_at INTEGER NOT NULL,
            first_touch INTEGER NOT NULL DEFAULT 0,
            proof_hash TEXT NOT NULL
          )`);
        db.run('CREATE UNIQUE INDEX IF NOT EXISTS attribution_one_first_touch ON attribution_touches (brand_id, chat_id) WHERE first_touch = 1');
        db.run('CREATE INDEX IF NOT EXISTS attribution_by_chat ON attribution_touches (brand_id, chat_id, captured_at)');
      } },
      { version: 2, name: 'bounded-touch-retention', up: (db) => {
        db.run('CREATE INDEX IF NOT EXISTS attribution_by_expiry ON attribution_touches (captured_at, id)');
        db.run('CREATE INDEX IF NOT EXISTS attribution_by_click ON attribution_touches (brand_id, chat_id, platform, click_id)');
      } },
      { version: 3, name: 'conversion-outbox', up: (db) => {
        // #463: a conversion is written down before it is sent, so a restart cannot lose it
        // and a repeat sync cannot send it twice.
        db.run(`
          CREATE TABLE IF NOT EXISTS attribution_conversions (
            idempotency_key TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            platform TEXT NOT NULL,
            event_name TEXT NOT NULL,
            click_id TEXT NOT NULL,
            value_cents INTEGER,
            currency TEXT,
            state TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            sent_at INTEGER
          )`);
        db.run('CREATE INDEX IF NOT EXISTS attribution_conversions_due ON attribution_conversions (state, next_attempt_at)');
        db.run('CREATE INDEX IF NOT EXISTS attribution_conversions_by_brand ON attribution_conversions (brand_id, state, created_at)');
      } },
      { version: 4, name: 'conversion-suppression-audit', up: (db) => {
        // #463: the ledger records when the click was captured and, when a conversion is held
        // back, why and when - so "not sent" is an auditable outcome, not a silent absence.
        // Rows written before this version keep a NULL click time; the flush gate falls back
        // to the origin's capture time for them.
        db.run('ALTER TABLE attribution_conversions ADD COLUMN click_captured_at INTEGER');
        db.run('ALTER TABLE attribution_conversions ADD COLUMN suppression_reason TEXT');
        db.run('ALTER TABLE attribution_conversions ADD COLUMN suppressed_at INTEGER');
        db.run('CREATE INDEX IF NOT EXISTS attribution_conversions_by_chat ON attribution_conversions (brand_id, chat_id, state)');
      } },
      { version: 5, name: 'funnel-pending-clicks', up: (db) => {
        // #463 slice b: a funnel click exists before any chat does. The pending row
        // holds it under a hashed one-time ref token until the first inbound message
        // carries the token back and the click binds to that chat.
        db.run('ALTER TABLE attribution_touches ADD COLUMN utm_term TEXT');
        db.run('ALTER TABLE attribution_touches ADD COLUMN utm_content TEXT');
        db.run(`
          CREATE TABLE IF NOT EXISTS attribution_pending_clicks (
            token_hash TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            platform TEXT NOT NULL,
            click_id TEXT,
            utm_source TEXT,
            utm_medium TEXT,
            utm_campaign TEXT,
            utm_term TEXT,
            utm_content TEXT,
            surface TEXT NOT NULL,
            captured_at INTEGER NOT NULL,
            bound_chat_id TEXT,
            bound_at INTEGER
          )`);
        db.run('CREATE INDEX IF NOT EXISTS attribution_pending_by_brand ON attribution_pending_clicks (brand_id, captured_at)');
      } }
    ]);
    const secretRow = asRecord(this.db.query('SELECT secret FROM attribution_secret WHERE singleton = 1').get());
    const secret = secretRow.secret;
    if (typeof secret !== 'string' || !secret) throw new Error('attribution secret is missing');
    this.secret = secret;
  }

  private hash(input: AttributionTouchInput): string {
    return createHmac('sha256', this.secret).update(proofFields(input)).digest('hex');
  }

  /** True when the stored hash still matches the touch's own fields. */
  verifyProof(touch: AttributionTouch): boolean {
    return this.hash(touch) === touch.proofHash;
  }

  /**
   * Records one touch. A click-id touch claims the origin when the chat has none yet;
   * an organic touch never claims it, because an organic inbound that arrives before a
   * real ad click would otherwise permanently hide the campaign that actually paid.
   * Returns the stored touch and whether it became the origin.
   */
  recordTouch(input: AttributionTouchInput): { touch: AttributionTouch; claimedOrigin: boolean; created: boolean } {
    if (!input.brandId || input.brandId.length > 128 || !input.chatId || input.chatId.length > 128 ||
        !Number.isSafeInteger(input.capturedAt) || input.capturedAt <= 0 ||
        (input.clickId !== undefined && !/^[A-Za-z0-9._~+/=-]{1,1024}$/.test(input.clickId))) {
      throw new Error('invalid attribution identity or timestamp');
    }
    if (!isPlatform(input.platform)) throw new Error(`unknown attribution platform: ${String(input.platform)}`);
    if (input.platform !== 'organic' && !input.clickId) {
      throw new Error('an attributed touch needs a click id');
    }
    const proofHash = this.hash(input);
    return sqliteTransaction(this.db, 'immediate', () => {
      const existingClick = this.db.query(`
        SELECT * FROM attribution_touches WHERE brand_id=? AND chat_id=? AND platform=? AND click_id IS ? LIMIT 1
      `).get(input.brandId, input.chatId, input.platform, input.clickId ?? null);
      if (existingClick) return { touch: this.decodeTouch(existingClick), claimedOrigin: false, created: false };
      const existingOrigin = this.db
        .query('SELECT id FROM attribution_touches WHERE brand_id = ? AND chat_id = ? AND click_id IS NOT NULL LIMIT 1')
        .get(input.brandId, input.chatId);
      const claimedOrigin = claimsOrigin(input.platform) && existingOrigin === null;
      const id = randomUUID();
      this.db.run(
        `INSERT INTO attribution_touches
           (id, brand_id, chat_id, platform, click_id, source_url, source_id, source_type,
            utm_source, utm_medium, utm_campaign, utm_term, utm_content, captured_at, first_touch, proof_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, input.brandId, input.chatId, input.platform, input.clickId ?? null,
          input.sourceUrl ?? null, input.sourceId ?? null, input.sourceType ?? null,
          input.utmSource ?? null, input.utmMedium ?? null, input.utmCampaign ?? null,
          input.utmTerm ?? null, input.utmContent ?? null,
          input.capturedAt, claimedOrigin ? 1 : 0, proofHash
        ]
      );
      return { touch: { ...input, id, firstTouch: claimedOrigin, proofHash }, claimedOrigin, created: true };
    });
  }

  /**
   * Where this conversation came from: the origin touch when a click id claimed it,
   * otherwise the earliest click-id touch, otherwise the earliest organic one. A late
   * ad click therefore still becomes the origin when only organic traffic was seen first.
   */
  getOrigin(brandId: string, chatId: string): AttributionOrigin | undefined {
    const row = this.db.query(
      `SELECT * FROM attribution_touches
        WHERE brand_id = ? AND chat_id = ?
        ORDER BY first_touch DESC, CASE WHEN click_id IS NULL THEN 1 ELSE 0 END, rowid
        LIMIT 1`
    ).get(brandId, chatId);
    if (!row) return undefined;
    return this.decodeOrigin(row);
  }

  /** Every brand with a recorded touch, so a periodic sync does not need a brand registry. */
  listBrandIds(): string[] {
    return this.db.query('SELECT DISTINCT brand_id FROM attribution_touches ORDER BY brand_id')
      .all()
      .map((row) => asRecord(row).brand_id)
      .filter((brandId): brandId is string => typeof brandId === 'string' && brandId.length > 0);
  }

  /** True when this chat already has any recorded touch, used to stamp organic only once. */
  hasAnyTouch(brandId: string, chatId: string): boolean {
    return this.db.query('SELECT 1 FROM attribution_touches WHERE brand_id = ? AND chat_id = ? LIMIT 1')
      .get(brandId, chatId) !== null;
  }

  /** Every touch for the chat, oldest first, including the ones that lost the origin. */
  listTouches(brandId: string, chatId: string): AttributionTouch[] {
    const rows = this.db.query(
      'SELECT * FROM attribution_touches WHERE brand_id = ? AND chat_id = ? ORDER BY captured_at, id'
    ).all(brandId, chatId);
    return rows.map((row) => this.decodeTouch(row));
  }

  pruneExpired(now = Date.now()): number {
    if (!Number.isSafeInteger(now) || now < RETENTION_MS) return 0;
    const removed = this.db.run(`
      DELETE FROM attribution_touches WHERE id IN (
        SELECT id FROM attribution_touches WHERE captured_at <= ? ORDER BY captured_at, id LIMIT 1000
      )
    `, [now - RETENTION_MS]).changes;
    // Pending clicks share the retention window: unbound ones past it can never bind,
    // and bound ones have already become touches with their own retention.
    this.db.run(`
      DELETE FROM attribution_pending_clicks WHERE token_hash IN (
        SELECT token_hash FROM attribution_pending_clicks WHERE captured_at <= ? ORDER BY captured_at, token_hash LIMIT 1000
      )
    `, [now - RETENTION_MS]);
    return removed;
  }

  /**
   * Stores one funnel click that has no chat yet and returns its one-time ref token.
   * The token travels in the WhatsApp prefill text; only its digest is kept here.
   */
  recordPendingClick(input: PendingClickInput): { token: string } {
    if (!input.brandId || input.brandId.length > 128 ||
        !Number.isSafeInteger(input.capturedAt) || input.capturedAt <= 0 ||
        (input.clickId !== undefined && !/^[A-Za-z0-9._~+/=-]{1,1024}$/.test(input.clickId))) {
      throw new Error('invalid pending click identity or timestamp');
    }
    if (!isPlatform(input.platform)) throw new Error(`unknown attribution platform: ${String(input.platform)}`);
    if (input.platform !== 'organic' && !input.clickId) {
      throw new Error('an attributed pending click needs a click id');
    }
    const token = newRefToken();
    this.db.run(
      `INSERT INTO attribution_pending_clicks
         (token_hash, brand_id, platform, click_id, utm_source, utm_medium, utm_campaign,
          utm_term, utm_content, surface, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        hashRefToken(token), input.brandId, input.platform, input.clickId ?? null,
        input.utmSource ?? null, input.utmMedium ?? null, input.utmCampaign ?? null,
        input.utmTerm ?? null, input.utmContent ?? null, input.surface, input.capturedAt,
      ]
    );
    return { token };
  }

  /**
   * Binds a pending funnel click to the chat whose first inbound carried its token.
   * The touch keeps the click's capturedAt, so first-touch order and conversion
   * expiry judge the moment of the click, not the moment of the bind. A token binds
   * once: spent, expired, or foreign-brand tokens bind nothing.
   */
  bindPendingClick(
    token: string,
    { brandId, chatId, now = Date.now() }: { brandId: string; chatId: string; now?: number }
  ): { bound: boolean; claimedOrigin: boolean } {
    if (!/^[0-9A-Z]{26}$/.test(token) || !Number.isSafeInteger(now)) return { bound: false, claimedOrigin: false };
    const tokenHash = hashRefToken(token);
    return sqliteTransaction(this.db, 'immediate', () => {
      const row = this.db.query(
        'SELECT * FROM attribution_pending_clicks WHERE token_hash = ? LIMIT 1'
      ).get(tokenHash);
      if (!row) return { bound: false, claimedOrigin: false };
      const rec = asRecord(row);
      const capturedAt = typeof rec.captured_at === 'number' ? rec.captured_at : 0;
      if (rec.brand_id !== brandId || rec.bound_chat_id !== null || capturedAt <= 0 ||
          now - capturedAt > PENDING_CLICK_TTL_MS || capturedAt > now) {
        return { bound: false, claimedOrigin: false };
      }
      const platform = rec.platform;
      if (!isPlatform(platform)) return { bound: false, claimedOrigin: false };
      const text = (key: string): string | undefined => {
        const value = rec[key];
        return typeof value === 'string' && value ? value : undefined;
      };
      const utms = {
        ...(text('utm_source') ? { utmSource: text('utm_source') } : {}),
        ...(text('utm_medium') ? { utmMedium: text('utm_medium') } : {}),
        ...(text('utm_campaign') ? { utmCampaign: text('utm_campaign') } : {}),
        ...(text('utm_term') ? { utmTerm: text('utm_term') } : {}),
        ...(text('utm_content') ? { utmContent: text('utm_content') } : {}),
      };
      const { claimedOrigin, created, touch } = this.recordTouch({
        brandId, chatId, platform, capturedAt,
        ...(text('click_id') ? { clickId: text('click_id') } : {}),
        ...utms,
      });
      // A UTM-only click lands on an organic touch the chat may already have from an ordinary
      // message. Fill that touch's missing campaign fields (never overwriting what it already
      // holds, and never touching a paid origin) so the funnel click is not silently lost.
      if (!created && platform === 'organic') this.fillMissingUtms(touch, utms);
      this.db.run(
        'UPDATE attribution_pending_clicks SET bound_chat_id = ?, bound_at = ? WHERE token_hash = ?',
        [chatId, now, tokenHash]
      );
      return { bound: true, claimedOrigin };
    });
  }

  /** Completes an organic touch's empty UTM fields and re-signs it, inside the caller's transaction. */
  private fillMissingUtms(
    touch: AttributionTouch,
    utms: Pick<AttributionTouchInput, 'utmSource' | 'utmMedium' | 'utmCampaign' | 'utmTerm' | 'utmContent'>,
  ): void {
    if (touch.platform !== 'organic' || touch.clickId) return;
    const merged: AttributionTouch = {
      ...touch,
      utmSource: touch.utmSource ?? utms.utmSource,
      utmMedium: touch.utmMedium ?? utms.utmMedium,
      utmCampaign: touch.utmCampaign ?? utms.utmCampaign,
      utmTerm: touch.utmTerm ?? utms.utmTerm,
      utmContent: touch.utmContent ?? utms.utmContent,
    };
    const changed = (['utmSource', 'utmMedium', 'utmCampaign', 'utmTerm', 'utmContent'] as const)
      .some((key) => merged[key] !== touch[key]);
    if (!changed) return;
    for (const key of ['utmSource', 'utmMedium', 'utmCampaign', 'utmTerm', 'utmContent'] as const) {
      if (merged[key] === undefined) delete merged[key];
    }
    this.db.run(
      `UPDATE attribution_touches
         SET utm_source = ?, utm_medium = ?, utm_campaign = ?, utm_term = ?, utm_content = ?, proof_hash = ?
       WHERE id = ?`,
      [
        merged.utmSource ?? null, merged.utmMedium ?? null, merged.utmCampaign ?? null,
        merged.utmTerm ?? null, merged.utmContent ?? null, this.hash(merged), touch.id,
      ]
    );
  }

  /** Funnel capture counts for the owner report: aggregates only, never ids or tokens. */
  pendingClickCounts(brandId: string, now = Date.now()): PendingClickCounts {
    const rows = this.db.query(
      'SELECT platform, bound_chat_id, captured_at FROM attribution_pending_clicks WHERE brand_id = ?'
    ).all(brandId);
    const counts: PendingClickCounts = {
      pending: 0, bound: 0, expired: 0,
      boundByPlatform: { meta: 0, google: 0, organic: 0 },
    };
    for (const row of rows) {
      const rec = asRecord(row);
      if (rec.bound_chat_id !== null && rec.bound_chat_id !== undefined) {
        counts.bound += 1;
        if (isPlatform(rec.platform)) counts.boundByPlatform[rec.platform] += 1;
      } else if (typeof rec.captured_at === 'number' && now - rec.captured_at > PENDING_CLICK_TTL_MS) {
        counts.expired += 1;
      } else {
        counts.pending += 1;
      }
    }
    return counts;
  }

  /** Records a planned conversion. A repeat with the same key is a no-op, not a second send. */
  enqueueConversion(conversion: PlannedConversion, now = Date.now()): boolean {
    const existing = this.db
      .query('SELECT 1 FROM attribution_conversions WHERE idempotency_key = ? LIMIT 1')
      .get(conversion.idempotencyKey);
    if (existing !== null) return false;
    this.db.run(
      `INSERT OR IGNORE INTO attribution_conversions
         (idempotency_key, brand_id, chat_id, platform, event_name, click_id, click_captured_at, value_cents, currency,
          state, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      [
        conversion.idempotencyKey, conversion.brandId, conversion.chatId, conversion.platform,
        conversion.eventName, conversion.clickId, conversion.clickCapturedAt, conversion.valueCents ?? null,
        conversion.currency ?? null, now, now
      ]
    );
    return true;
  }

  /** Conversions due for a delivery attempt, oldest first. */
  dueConversions(now: number, limit = 25): DueConversion[] {
    const rows = this.db.query(
      `SELECT * FROM attribution_conversions
        WHERE state = 'pending' AND next_attempt_at <= ?
        ORDER BY next_attempt_at, idempotency_key LIMIT ?`
    ).all(now, limit);
    return rows.map((row) => {
      const rec = asRecord(row);
      return this.decodeConversion(rec, typeof rec.attempts === 'number' ? rec.attempts : 0);
    });
  }

  markConversionSent(idempotencyKey: string, now = Date.now()): void {
    this.db.run(
      "UPDATE attribution_conversions SET state = 'sent', sent_at = ?, last_error = NULL WHERE idempotency_key = ?",
      [now, idempotencyKey]
    );
  }

  markConversionFailed(
    idempotencyKey: string,
    { attempts, nextAttemptAt, dead, error }: { attempts: number; nextAttemptAt: number; dead: boolean; error: string }
  ): void {
    this.db.run(
      'UPDATE attribution_conversions SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ? WHERE idempotency_key = ?',
      [dead ? 'dead' : 'pending', attempts, nextAttemptAt, error.slice(0, 200), idempotencyKey]
    );
  }

  /**
   * Holds a pending conversion back for good, with the reason on the row. Suppression is
   * terminal like death but says something different: the platform never rejected this
   * conversion, this app decided it must not be sent.
   */
  markConversionSuppressed(idempotencyKey: string, reason: ConversionSuppressionReason, now = Date.now()): void {
    this.db.run(
      `UPDATE attribution_conversions
          SET state = 'suppressed', suppression_reason = ?, suppressed_at = ?
        WHERE idempotency_key = ? AND state = 'pending'`,
      [reason, now, idempotencyKey]
    );
  }

  /**
   * Moves a pending conversion's next attempt without spending one. Used when the suppression
   * verdict is unknown: the conversion waits for an answer instead of burning its retry
   * budget on a question nobody could answer.
   */
  deferConversion(idempotencyKey: string, nextAttemptAt: number): void {
    this.db.run(
      "UPDATE attribution_conversions SET next_attempt_at = ? WHERE idempotency_key = ? AND state = 'pending'",
      [nextAttemptAt, idempotencyKey]
    );
  }

  /**
   * Suppresses every pending conversion for one chat and returns how many. An opt-out recorded
   * after a conversion was queued reaches the queue through here, so the flush is not the
   * only moment an opted-out contact is protected.
   */
  suppressPendingForChat(brandId: string, chatId: string, reason: ConversionSuppressionReason, now = Date.now()): number {
    return this.db.run(
      `UPDATE attribution_conversions
          SET state = 'suppressed', suppression_reason = ?, suppressed_at = ?
        WHERE brand_id = ? AND chat_id = ? AND state = 'pending'`,
      [reason, now, brandId, chatId]
    ).changes;
  }

  /** How many conversions suppression held back for a brand, by reason. */
  conversionSuppressionCounts(brandId: string): ConversionSuppressionCounts {
    const counts: ConversionSuppressionCounts = { optedOut: 0, clickExpired: 0, clickAgeUnknown: 0 };
    const rows = this.db.query(
      `SELECT suppression_reason AS reason, COUNT(*) AS total FROM attribution_conversions
        WHERE brand_id = ? AND state = 'suppressed' GROUP BY suppression_reason`
    ).all(brandId);
    for (const row of rows) {
      const rec = asRecord(row);
      const total = typeof rec.total === 'number' ? rec.total : 0;
      if (rec.reason === 'opted_out') counts.optedOut = total;
      else if (rec.reason === 'click_expired') counts.clickExpired = total;
      else if (rec.reason === 'click_age_unknown') counts.clickAgeUnknown = total;
    }
    return counts;
  }

  /** The owner's view of the ledger: what was planned, what went, and what did not. */
  listConversions(brandId: string, limit = 100): {
    idempotencyKey: string; eventName: string; state: string; attempts: number; suppressionReason?: string;
  }[] {
    return this.db.query(
      'SELECT * FROM attribution_conversions WHERE brand_id = ? ORDER BY created_at DESC, idempotency_key LIMIT ?'
    ).all(brandId, limit).map((row) => {
      const rec = asRecord(row);
      const listed: {
        idempotencyKey: string; eventName: string; state: string; attempts: number; suppressionReason?: string;
      } = {
        idempotencyKey: typeof rec.idempotency_key === 'string' ? rec.idempotency_key : '',
        eventName: typeof rec.event_name === 'string' ? rec.event_name : '',
        state: typeof rec.state === 'string' ? rec.state : 'pending',
        attempts: typeof rec.attempts === 'number' ? rec.attempts : 0,
      };
      if (typeof rec.suppression_reason === 'string' && rec.suppression_reason) {
        listed.suppressionReason = rec.suppression_reason;
      }
      return listed;
    });
  }

  private decodeConversion(rec: Record<string, unknown>, attempts: number): DueConversion {
    const text = (key: string): string | undefined => {
      const value = rec[key];
      return typeof value === 'string' && value ? value : undefined;
    };
    const platform = text('platform');
    if (platform !== 'meta' && platform !== 'google') throw new Error('conversion row has an unknown platform');
    return {
      brandId: text('brand_id') ?? '',
      chatId: text('chat_id') ?? '',
      platform,
      eventName: text('event_name') ?? '',
      clickId: text('click_id') ?? '',
      // Rows written before migration v4 have no stored click time; the flush gate falls
      // back to the origin's capture time for those instead of inventing one here.
      clickCapturedAt: typeof rec.click_captured_at === 'number' ? rec.click_captured_at : undefined,
      idempotencyKey: text('idempotency_key') ?? '',
      attempts,
      enqueuedAt: typeof rec.created_at === 'number' ? rec.created_at : 0,
      ...(typeof rec.value_cents === 'number' ? { valueCents: rec.value_cents } : {}),
      ...(text('currency') ? { currency: text('currency') } : {}),
    };
  }

  close(): void {
    this.db.close();
  }

  private decodeOrigin(row: unknown): AttributionOrigin {
    const touch = this.decodeTouch(row);
    return {
      platform: touch.platform,
      ...(touch.clickId ? { clickId: touch.clickId } : {}),
      ...(touch.sourceUrl ? { sourceUrl: touch.sourceUrl } : {}),
      ...(touch.sourceId ? { sourceId: touch.sourceId } : {}),
      ...(touch.sourceType ? { sourceType: touch.sourceType } : {}),
      ...(touch.utmSource ? { utmSource: touch.utmSource } : {}),
      ...(touch.utmMedium ? { utmMedium: touch.utmMedium } : {}),
      ...(touch.utmCampaign ? { utmCampaign: touch.utmCampaign } : {}),
      ...(touch.utmTerm ? { utmTerm: touch.utmTerm } : {}),
      ...(touch.utmContent ? { utmContent: touch.utmContent } : {}),
      capturedAt: touch.capturedAt,
      proofHash: touch.proofHash,
    };
  }

  private decodeTouch(row: unknown): AttributionTouch {
    const rec = asRecord(row);
    const text = (key: string): string | undefined => {
      const value = rec[key];
      return typeof value === 'string' && value ? value : undefined;
    };
    const platform = rec.platform;
    if (!isPlatform(platform)) throw new Error('attribution row has an unknown platform');
    if (typeof rec.id !== 'string' || typeof rec.brand_id !== 'string' || typeof rec.chat_id !== 'string' ||
        typeof rec.captured_at !== 'number' || typeof rec.proof_hash !== 'string') {
      throw new Error('attribution row is incomplete');
    }
    return {
      id: rec.id,
      brandId: rec.brand_id,
      chatId: rec.chat_id,
      platform,
      ...(text('click_id') ? { clickId: text('click_id') } : {}),
      ...(text('source_url') ? { sourceUrl: text('source_url') } : {}),
      ...(text('source_id') ? { sourceId: text('source_id') } : {}),
      ...(text('source_type') ? { sourceType: text('source_type') } : {}),
      ...(text('utm_source') ? { utmSource: text('utm_source') } : {}),
      ...(text('utm_medium') ? { utmMedium: text('utm_medium') } : {}),
      ...(text('utm_campaign') ? { utmCampaign: text('utm_campaign') } : {}),
      ...(text('utm_term') ? { utmTerm: text('utm_term') } : {}),
      ...(text('utm_content') ? { utmContent: text('utm_content') } : {}),
      capturedAt: rec.captured_at,
      firstTouch: rec.first_touch === 1,
      proofHash: rec.proof_hash,
    };
  }
}

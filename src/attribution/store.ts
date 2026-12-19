import type { Database } from 'bun:sqlite';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import type { AttributionOrigin, AttributionPlatform, AttributionTouch, AttributionTouchInput } from './types';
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

const proofFields = (input: AttributionTouchInput): string => JSON.stringify([
  input.brandId, input.chatId, input.platform, input.clickId ?? '', input.sourceUrl ?? '',
  input.sourceId ?? '', input.sourceType ?? '', input.utmSource ?? '', input.utmMedium ?? '',
  input.utmCampaign ?? '', input.capturedAt,
]);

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
            utm_source, utm_medium, utm_campaign, captured_at, first_touch, proof_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, input.brandId, input.chatId, input.platform, input.clickId ?? null,
          input.sourceUrl ?? null, input.sourceId ?? null, input.sourceType ?? null,
          input.utmSource ?? null, input.utmMedium ?? null, input.utmCampaign ?? null,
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
    return this.db.run(`
      DELETE FROM attribution_touches WHERE id IN (
        SELECT id FROM attribution_touches WHERE captured_at <= ? ORDER BY captured_at, id LIMIT 1000
      )
    `, [now - RETENTION_MS]).changes;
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
      capturedAt: rec.captured_at,
      firstTouch: rec.first_touch === 1,
      proofHash: rec.proof_hash,
    };
  }
}

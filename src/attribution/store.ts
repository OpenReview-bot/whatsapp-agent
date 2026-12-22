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
  ClickIdKind, PendingClickCounts, PendingClickInput,
} from './types';
import {
  decodeAttributionSettings, mergeAttributionSettings,
  type AttributionSettings, type AttributionSettingsPatch,
} from './settings';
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

/** One ledger row as the owner panel lists it. Click ids never appear here. */
export interface ListedConversion {
  idempotencyKey: string;
  eventName: string;
  platform: 'meta' | 'google';
  state: string;
  attempts: number;
  nextAttemptAt: number;
  suppressionReason?: string;
  lastError?: string;
  clickIdKind?: ClickIdKind;
}

export interface PlatformConversionHealth {
  pending: number;
  sent: number;
  dead: number;
  suppressed: number;
  lastError?: string;
}

export type ConversionHealth = Record<'meta' | 'google', PlatformConversionHealth>;

/** A Lead Ads delivery's lifecycle: received → intaken | refused | fetch_failed (retryable). */
export type LeadAdState = 'received' | 'intaken' | 'refused' | 'fetch_failed';

const LEAD_AD_STATES = new Set<string>(['received', 'intaken', 'refused', 'fetch_failed']);
const isLeadAdState = (value: unknown): value is LeadAdState =>
  typeof value === 'string' && LEAD_AD_STATES.has(value);

/** An origin as merge previews name it: platform and campaign, never the click id. */
export interface CarryOriginSummary {
  platform: AttributionPlatform;
  campaign?: string;
  capturedAt: number;
}

export interface AttributionCarryPreview {
  originWinner: 'source' | 'survivor' | 'none';
  sourceOrigin?: CarryOriginSummary;
  survivorOrigin?: CarryOriginSummary;
  sourceTouches: number;
  survivorTouches: number;
  pendingConversions: number;
}

export interface AttributionCarryResult {
  originWinner: 'source' | 'survivor' | 'none';
  touchesMoved: number;
  touchesDeduped: number;
  conversionsMoved: number;
  conversionsDeduped: number;
  pendingClicksMoved: number;
  leadAdsMoved: number;
}

function carryOriginSummary(origin: AttributionOrigin): CarryOriginSummary {
  return {
    platform: origin.platform,
    ...(origin.utmCampaign ? { campaign: origin.utmCampaign } : {}),
    capturedAt: origin.capturedAt,
  };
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
// existed keep verifying against the hash they were written with. The click-id kind
// follows the same rule for the kinds legacy rows could carry implicitly (gclid,
// ctwa_clid); a distinguishing kind (gbraid, wbraid, fbclid, leadgen) joins the proof.
const proofFields = (input: AttributionTouchInput): string => JSON.stringify([
  input.brandId, input.chatId, input.platform, input.clickId ?? '', input.sourceUrl ?? '',
  input.sourceId ?? '', input.sourceType ?? '', input.utmSource ?? '', input.utmMedium ?? '',
  input.utmCampaign ?? '', input.capturedAt,
  ...(input.utmTerm || input.utmContent ? [input.utmTerm ?? '', input.utmContent ?? ''] : []),
  ...(input.clickIdKind && input.clickIdKind !== 'gclid' && input.clickIdKind !== 'ctwa_clid'
    ? [input.clickIdKind] : []),
]);

const CLICK_ID_KINDS = new Set<string>(['gclid', 'gbraid', 'wbraid', 'ctwa_clid', 'fbclid', 'leadgen']);
const isClickIdKind = (value: unknown): value is ClickIdKind =>
  typeof value === 'string' && CLICK_ID_KINDS.has(value);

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
      } },
      { version: 6, name: 'senders-settings-lead-ads', up: (db) => {
        // #463 remainders: click-id kinds (Google uploads and the Lead Ads
        // guard turn on them), the owner's rules settings, and the Lead Ads
        // dedupe ledger. Rows written before this version keep a NULL kind;
        // readers treat absence as the platform's legacy kind.
        db.run('ALTER TABLE attribution_touches ADD COLUMN click_id_kind TEXT');
        db.run('ALTER TABLE attribution_pending_clicks ADD COLUMN click_id_kind TEXT');
        db.run('ALTER TABLE attribution_conversions ADD COLUMN click_id_kind TEXT');
        db.run(`
          CREATE TABLE IF NOT EXISTS attribution_settings (
            brand_id TEXT PRIMARY KEY,
            settings_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          )`);
        db.run(`
          CREATE TABLE IF NOT EXISTS attribution_lead_ads (
            leadgen_id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT,
            ad_id TEXT,
            form_id TEXT,
            state TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`);
        db.run('CREATE INDEX IF NOT EXISTS attribution_lead_ads_by_brand ON attribution_lead_ads (brand_id, created_at)');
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
           (id, brand_id, chat_id, platform, click_id, click_id_kind, source_url, source_id, source_type,
            utm_source, utm_medium, utm_campaign, utm_term, utm_content, captured_at, first_touch, proof_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, input.brandId, input.chatId, input.platform, input.clickId ?? null, input.clickIdKind ?? null,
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
    // Lead Ads dedupe rows share the window: past it the intaken touch is
    // pruned too, and Meta no longer redelivers, so the row names a contact
    // for no remaining purpose.
    this.db.run(`
      DELETE FROM attribution_lead_ads WHERE leadgen_id IN (
        SELECT leadgen_id FROM attribution_lead_ads WHERE created_at <= ? ORDER BY created_at, leadgen_id LIMIT 1000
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
         (token_hash, brand_id, platform, click_id, click_id_kind, utm_source, utm_medium, utm_campaign,
          utm_term, utm_content, surface, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        hashRefToken(token), input.brandId, input.platform, input.clickId ?? null, input.clickIdKind ?? null,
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
        ...(isClickIdKind(rec.click_id_kind) ? { clickIdKind: rec.click_id_kind } : {}),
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
         (idempotency_key, brand_id, chat_id, platform, event_name, click_id, click_id_kind, click_captured_at, value_cents, currency,
          state, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      [
        conversion.idempotencyKey, conversion.brandId, conversion.chatId, conversion.platform,
        conversion.eventName, conversion.clickId, conversion.clickIdKind ?? null, conversion.clickCapturedAt,
        conversion.valueCents ?? null, conversion.currency ?? null, now, now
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
  listConversions(brandId: string, limit = 100): ListedConversion[] {
    return this.db.query(
      'SELECT * FROM attribution_conversions WHERE brand_id = ? ORDER BY created_at DESC, idempotency_key LIMIT ?'
    ).all(brandId, limit).map((row) => {
      const rec = asRecord(row);
      const listed: ListedConversion = {
        idempotencyKey: typeof rec.idempotency_key === 'string' ? rec.idempotency_key : '',
        eventName: typeof rec.event_name === 'string' ? rec.event_name : '',
        platform: rec.platform === 'google' ? 'google' : 'meta',
        state: typeof rec.state === 'string' ? rec.state : 'pending',
        attempts: typeof rec.attempts === 'number' ? rec.attempts : 0,
        nextAttemptAt: typeof rec.next_attempt_at === 'number' ? rec.next_attempt_at : 0,
      };
      if (typeof rec.suppression_reason === 'string' && rec.suppression_reason) {
        listed.suppressionReason = rec.suppression_reason;
      }
      if (typeof rec.last_error === 'string' && rec.last_error) listed.lastError = rec.last_error;
      if (isClickIdKind(rec.click_id_kind)) listed.clickIdKind = rec.click_id_kind;
      return listed;
    });
  }

  /** Per-platform sender health for the owner panel: counts and the latest failure. */
  conversionHealth(brandId: string): ConversionHealth {
    const health: ConversionHealth = {
      meta: { pending: 0, sent: 0, dead: 0, suppressed: 0 },
      google: { pending: 0, sent: 0, dead: 0, suppressed: 0 },
    };
    const rows = this.db.query(
      `SELECT platform, state, COUNT(*) AS total FROM attribution_conversions
        WHERE brand_id = ? GROUP BY platform, state`
    ).all(brandId);
    for (const row of rows) {
      const rec = asRecord(row);
      const bucket = rec.platform === 'google' ? health.google : rec.platform === 'meta' ? health.meta : undefined;
      if (!bucket || typeof rec.total !== 'number') continue;
      if (rec.state === 'pending') bucket.pending = rec.total;
      else if (rec.state === 'sent') bucket.sent = rec.total;
      else if (rec.state === 'dead') bucket.dead = rec.total;
      else if (rec.state === 'suppressed') bucket.suppressed = rec.total;
    }
    const errors = this.db.query(
      `SELECT platform, last_error FROM attribution_conversions
        WHERE brand_id = ? AND last_error IS NOT NULL ORDER BY created_at DESC, idempotency_key`
    ).all(brandId);
    for (const row of errors) {
      const rec = asRecord(row);
      const bucket = rec.platform === 'google' ? health.google : rec.platform === 'meta' ? health.meta : undefined;
      if (bucket && bucket.lastError === undefined && typeof rec.last_error === 'string' && rec.last_error) {
        bucket.lastError = rec.last_error;
      }
    }
    return health;
  }

  /**
   * The owner's retry action: a dead conversion goes back to pending with a
   * fresh attempt budget, a pending one becomes due now. Sent and suppressed
   * rows refuse — a suppressed conversion was held back on consent grounds,
   * and no retry button may override that.
   */
  retryConversion(idempotencyKey: string, now = Date.now()): boolean {
    const revived = this.db.run(
      `UPDATE attribution_conversions
          SET state = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL
        WHERE idempotency_key = ? AND state = 'dead'`,
      [now, idempotencyKey]
    ).changes;
    if (revived > 0) return true;
    return this.db.run(
      "UPDATE attribution_conversions SET next_attempt_at = ? WHERE idempotency_key = ? AND state = 'pending'",
      [now, idempotencyKey]
    ).changes > 0;
  }

  /** The owner's attribution rules for a brand; defaults until first saved. */
  getAttributionSettings(brandId: string): AttributionSettings {
    const row = this.db.query(
      'SELECT settings_json FROM attribution_settings WHERE brand_id = ? LIMIT 1'
    ).get(brandId);
    if (!row) return decodeAttributionSettings(undefined);
    const raw = asRecord(row).settings_json;
    if (typeof raw !== 'string') return decodeAttributionSettings(undefined);
    try {
      return decodeAttributionSettings(JSON.parse(raw));
    } catch {
      return decodeAttributionSettings(undefined);
    }
  }

  /** Saves a validated settings patch and returns the effective settings. */
  saveAttributionSettings(brandId: string, patch: AttributionSettingsPatch, now = Date.now()): AttributionSettings {
    const next = mergeAttributionSettings(this.getAttributionSettings(brandId), patch);
    this.db.run(
      `INSERT INTO attribution_settings (brand_id, settings_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(brand_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
      [brandId, JSON.stringify(next), now]
    );
    return next;
  }

  /**
   * Records a Lead Ads delivery before its lead is fetched, so Meta's
   * redeliveries dedupe on the leadgen id. Returns the stored row; a row in
   * a terminal state (intaken, refused) is never reprocessed, while a
   * fetch-failed row may be retried by the next redelivery.
   */
  recordLeadAd(input: {
    leadgenId: string; brandId: string; adId?: string; formId?: string; now?: number;
  }): { state: LeadAdState; created: boolean } {
    const now = input.now ?? Date.now();
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO attribution_lead_ads
         (leadgen_id, brand_id, ad_id, form_id, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'received', ?, ?)`,
      [input.leadgenId, input.brandId, input.adId ?? null, input.formId ?? null, now, now]
    ).changes;
    const row = this.db.query(
      'SELECT state FROM attribution_lead_ads WHERE leadgen_id = ? LIMIT 1'
    ).get(input.leadgenId);
    const state = row ? asRecord(row).state : 'received';
    return { state: isLeadAdState(state) ? state : 'received', created: inserted > 0 };
  }

  /** Moves a lead row to its outcome state, naming the chat it intaken into. */
  markLeadAd(leadgenId: string, state: LeadAdState, chatId?: string, now = Date.now()): void {
    this.db.run(
      'UPDATE attribution_lead_ads SET state = ?, chat_id = COALESCE(?, chat_id), updated_at = ? WHERE leadgen_id = ?',
      [state, chatId ?? null, now, leadgenId]
    );
  }

  /**
   * What a #424 identity merge would do to attribution, without writing:
   * first-touch wins across the pair, so the earlier click origin survives
   * and the later touch is kept as history.
   */
  previewAttributionCarry(brandId: string, sourceChatId: string, survivorChatId: string): AttributionCarryPreview {
    const sourceOrigin = this.getOrigin(brandId, sourceChatId);
    const survivorOrigin = this.getOrigin(brandId, survivorChatId);
    const originWinner = this.carryWinner(brandId, sourceChatId, survivorChatId);
    const pending = this.db.query(
      `SELECT COUNT(*) AS total FROM attribution_conversions
        WHERE brand_id = ? AND chat_id = ? AND state = 'pending'`
    ).get(brandId, sourceChatId);
    const pendingTotal = pending ? asRecord(pending).total : undefined;
    return {
      originWinner,
      ...(sourceOrigin ? { sourceOrigin: carryOriginSummary(sourceOrigin) } : {}),
      ...(survivorOrigin ? { survivorOrigin: carryOriginSummary(survivorOrigin) } : {}),
      sourceTouches: this.listTouches(brandId, sourceChatId).length,
      survivorTouches: this.listTouches(brandId, survivorChatId).length,
      pendingConversions: typeof pendingTotal === 'number' ? pendingTotal : 0,
    };
  }

  /**
   * The carry crowns the pair's earliest click touch, ordered by capture
   * time then touch id — the preview judges by the same ordering over the
   * same rows, so the plan and the apply can never name different winners,
   * including when both clicks share a capture time.
   */
  private carryWinner(
    brandId: string, sourceChatId: string, survivorChatId: string
  ): 'source' | 'survivor' | 'none' {
    const earliestClick = (chatId: string): { capturedAt: number; id: string } | undefined => {
      const row = this.db.query(
        `SELECT id, captured_at FROM attribution_touches
          WHERE brand_id = ? AND chat_id = ? AND click_id IS NOT NULL
          ORDER BY captured_at, id LIMIT 1`
      ).get(brandId, chatId);
      if (!row) return undefined;
      const rec = asRecord(row);
      return typeof rec.id === 'string' && typeof rec.captured_at === 'number'
        ? { capturedAt: rec.captured_at, id: rec.id } : undefined;
    };
    const sourceClick = earliestClick(sourceChatId);
    const survivorClick = earliestClick(survivorChatId);
    if (!sourceClick && !survivorClick) return 'none';
    if (!sourceClick) return 'survivor';
    if (!survivorClick) return 'source';
    if (sourceClick.capturedAt !== survivorClick.capturedAt) {
      return sourceClick.capturedAt < survivorClick.capturedAt ? 'source' : 'survivor';
    }
    return sourceClick.id < survivorClick.id ? 'source' : 'survivor';
  }

  /**
   * Carries attribution across an identity merge, in one attribution-store
   * transaction: source touches move to the survivor (proof hashes are
   * recomputed, since the chat id is part of the proof), the earlier click
   * keeps first-touch, identical clicks dedupe, pending conversions re-point
   * with survivor idempotency keys (a collision keeps the survivor's row),
   * and terminal ledger rows stay under the id they were written with —
   * they are the audit trail, matching the merge's send-ledger policy.
   */
  carryAttributionOnMerge(
    brandId: string, sourceChatId: string, survivorChatId: string
  ): AttributionCarryResult {
    return sqliteTransaction(this.db, 'immediate', () => {
      const preview = this.previewAttributionCarry(brandId, sourceChatId, survivorChatId);
      const sourceTouches = this.listTouches(brandId, sourceChatId);
      const survivorTouches = this.listTouches(brandId, survivorChatId);
      const survivorClicks = new Set(
        survivorTouches.filter((t) => t.clickId).map((t) => `${t.platform}:${t.clickId}`)
      );
      let touchesMoved = 0;
      let touchesDeduped = 0;
      for (const touch of sourceTouches) {
        if (touch.clickId && survivorClicks.has(`${touch.platform}:${touch.clickId}`)) {
          this.db.run('DELETE FROM attribution_touches WHERE id = ?', [touch.id]);
          touchesDeduped += 1;
          continue;
        }
        const moved: AttributionTouchInput = { ...touch, chatId: survivorChatId };
        this.db.run(
          'UPDATE attribution_touches SET chat_id = ?, first_touch = 0, proof_hash = ? WHERE id = ?',
          [survivorChatId, this.hash(moved), touch.id]
        );
        touchesMoved += 1;
      }
      // First-touch is one row per chat: demote every click touch, then crown
      // the earliest click — the origin the pair's history actually started with.
      this.db.run(
        'UPDATE attribution_touches SET first_touch = 0 WHERE brand_id = ? AND chat_id = ?',
        [brandId, survivorChatId]
      );
      const winner = this.db.query(
        `SELECT id FROM attribution_touches
          WHERE brand_id = ? AND chat_id = ? AND click_id IS NOT NULL
          ORDER BY captured_at, id LIMIT 1`
      ).get(brandId, survivorChatId);
      const winnerId = winner ? asRecord(winner).id : undefined;
      if (typeof winnerId === 'string') {
        this.db.run('UPDATE attribution_touches SET first_touch = 1 WHERE id = ?', [winnerId]);
      }

      let conversionsMoved = 0;
      let conversionsDeduped = 0;
      const pendingRows = this.db.query(
        `SELECT * FROM attribution_conversions
          WHERE brand_id = ? AND chat_id = ? AND state = 'pending'`
      ).all(brandId, sourceChatId);
      for (const row of pendingRows) {
        const rec = asRecord(row);
        const platform = typeof rec.platform === 'string' ? rec.platform : '';
        const eventName = typeof rec.event_name === 'string' ? rec.event_name : '';
        const oldKey = typeof rec.idempotency_key === 'string' ? rec.idempotency_key : '';
        const newKey = `${platform}:${eventName}:${brandId}:${survivorChatId}`;
        const collision = this.db.query(
          'SELECT 1 FROM attribution_conversions WHERE idempotency_key = ? LIMIT 1'
        ).get(newKey);
        if (collision !== null && newKey !== oldKey) {
          this.db.run('DELETE FROM attribution_conversions WHERE idempotency_key = ?', [oldKey]);
          conversionsDeduped += 1;
          continue;
        }
        this.db.run(
          'UPDATE attribution_conversions SET chat_id = ?, idempotency_key = ? WHERE idempotency_key = ?',
          [survivorChatId, newKey, oldKey]
        );
        conversionsMoved += 1;
      }

      const pendingClicksMoved = this.db.run(
        'UPDATE attribution_pending_clicks SET bound_chat_id = ? WHERE brand_id = ? AND bound_chat_id = ?',
        [survivorChatId, brandId, sourceChatId]
      ).changes;
      const leadAdsMoved = this.db.run(
        'UPDATE attribution_lead_ads SET chat_id = ? WHERE brand_id = ? AND chat_id = ?',
        [survivorChatId, brandId, sourceChatId]
      ).changes;

      return {
        originWinner: preview.originWinner,
        touchesMoved, touchesDeduped, conversionsMoved, conversionsDeduped,
        pendingClicksMoved, leadAdsMoved,
      };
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
      ...(isClickIdKind(rec.click_id_kind) ? { clickIdKind: rec.click_id_kind } : {}),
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
      ...(touch.clickIdKind ? { clickIdKind: touch.clickIdKind } : {}),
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
      ...(isClickIdKind(rec.click_id_kind) ? { clickIdKind: rec.click_id_kind } : {}),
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

import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../persistence/sqlite/migrations';
import { isAudienceFilter } from './broadcast-store';
import type { BroadcastAudienceFilter } from './broadcast-types';
import { isValidImageMediaUrl } from './send-ledger';
import {
  readChoice,
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from './sqlite-values';

/**
 * #499: durable WhatsApp Status posts. One row per post carries the whole
 * lifecycle (scheduled → posting → posted → expired, with cancelled /
 * deleted / failed / uncertain exits) plus the dispatch claim that makes
 * restart recovery safe: a claim whose dispatch never started reschedules,
 * a claim that started without a native message id holds as `uncertain`
 * for the operator instead of risking a duplicate post. Per-viewer
 * delivery/view receipts fold into `status_post_views`, keyed by the
 * viewer JID the transport reports, so stats survive restarts.
 *
 * The store is SQLite-only per-store migrations ('memory.status_posts'
 * v1), the same tier broadcasts use; no PostgreSQL migration is involved.
 */

export type StatusPostKind = 'text' | 'image' | 'video';
export const STATUS_POST_KINDS: readonly StatusPostKind[] = ['text', 'image', 'video'];

export type StatusPostState =
  | 'scheduled'
  | 'posting'
  | 'posted'
  | 'expired'
  | 'cancelled'
  | 'deleted'
  | 'failed'
  | 'uncertain';
export const STATUS_POST_STATES: readonly StatusPostState[] = [
  'scheduled', 'posting', 'posted', 'expired', 'cancelled', 'deleted', 'failed', 'uncertain',
];

/** WhatsApp keeps a Status post visible for 24 hours after it lands. */
export const STATUS_VISIBILITY_MS = 24 * 60 * 60_000;
/** Baileys text statuses accept a small closed font set (0-5). */
export const STATUS_TEXT_FONTS: readonly number[] = [0, 1, 2, 3, 4, 5];
export const STATUS_TEXT_MAX_CHARS = 700;
export const STATUS_CAPTION_MAX_CHARS = 1024;

export interface StatusPost {
  id: string;
  kind: StatusPostKind;
  /** Text body for text posts; caption for image/video posts (may be empty). */
  text: string;
  mediaUrl?: string;
  backgroundColor?: string;
  font?: number;
  audienceFilter: BroadcastAudienceFilter;
  status: StatusPostState;
  scheduledAt: number;
  postedAt?: number;
  expiresAt?: number;
  nativeMessageId?: string;
  audienceCount?: number;
  failureReason?: string;
  /** Bumped on every content/schedule change; the ledger intent keys on it. */
  revision: number;
  claimOwner?: string;
  claimExpiresAt?: number;
  dispatchStartedAt?: number;
  intentId?: string;
  createdBy: 'owner' | 'agent';
  createdAt: number;
  updatedAt: number;
}

export interface StatusPostInput {
  kind: StatusPostKind;
  text: string;
  mediaUrl?: string;
  backgroundColor?: string;
  font?: number;
  audienceFilter: BroadcastAudienceFilter;
  scheduledAt: number;
  createdBy: 'owner' | 'agent';
}

export interface StatusPostStats {
  postId: string;
  audienceCount: number;
  delivered: number;
  viewed: number;
  /** viewed / audienceCount, 0 when the audience is unknown or empty. */
  viewRate: number;
}

export interface StatusPostView {
  postId: string;
  viewerJid: string;
  deliveredAt?: number;
  viewedAt?: number;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/**
 * Write-side validation mirroring the read-side decoder. Runs before any
 * persistence so an invalid post can never reach the tables, and again at
 * dispatch for the stored segment (fail closed on a corrupt segment).
 */
export function assertValidStatusPostInput(input: StatusPostInput): void {
  if (!STATUS_POST_KINDS.includes(input.kind)) throw new Error(`Invalid status post kind: ${input.kind}`);
  if (typeof input.text !== 'string') throw new Error('Invalid status post: text is required');
  if (input.kind === 'text') {
    if (!input.text.trim()) throw new Error('Invalid status post: a text status needs text');
    if (input.text.length > STATUS_TEXT_MAX_CHARS) throw new Error('Invalid status post: text exceeds the WhatsApp status limit');
    if (input.mediaUrl !== undefined) throw new Error('Invalid status post: a text status carries no media URL');
    if (input.backgroundColor !== undefined && !HEX_COLOR.test(input.backgroundColor)) {
      throw new Error('Invalid status post: backgroundColor must be a #RRGGBB hex color');
    }
    if (input.font !== undefined && !STATUS_TEXT_FONTS.includes(input.font)) {
      throw new Error('Invalid status post: font must be one of 0-5');
    }
  } else {
    if (!isValidImageMediaUrl(input.mediaUrl)) {
      throw new Error('Invalid status post: an image/video status needs a public https media URL');
    }
    if (input.text.length > STATUS_CAPTION_MAX_CHARS) throw new Error('Invalid status post: caption exceeds the WhatsApp limit');
    if (input.backgroundColor !== undefined || input.font !== undefined) {
      throw new Error('Invalid status post: backgroundColor/font apply to text statuses only');
    }
  }
  if (!isAudienceFilter(input.audienceFilter)) throw new Error('Invalid status post audience filter');
  if (!Number.isSafeInteger(input.scheduledAt) || input.scheduledAt < 1) {
    throw new Error('Invalid status post: scheduledAt must be a positive timestamp');
  }
  if (input.createdBy !== 'owner' && input.createdBy !== 'agent') {
    throw new Error('Invalid status post creator');
  }
}

function decodeAudienceFilter(raw: string): BroadcastAudienceFilter {
  const value: unknown = JSON.parse(raw);
  if (!isAudienceFilter(value)) throw new Error('Invalid status post audience filter');
  return value;
}

export class StatusStore {
  constructor(private readonly db: Database) {
    runMigrations(this.db, 'memory.status_posts', [
      { version: 1, name: 'baseline', up: () => this.init() },
    ]);
  }

  private init(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS status_posts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        media_url TEXT,
        background_color TEXT,
        font INTEGER,
        audience_filter_json TEXT NOT NULL,
        status TEXT NOT NULL,
        scheduled_at INTEGER NOT NULL,
        posted_at INTEGER,
        expires_at INTEGER,
        native_message_id TEXT,
        audience_count INTEGER,
        failure_reason TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        claim_owner TEXT,
        claim_expires_at INTEGER,
        dispatch_started_at INTEGER,
        intent_id TEXT,
        created_by TEXT NOT NULL DEFAULT 'owner',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_status_posts_due ON status_posts(status, scheduled_at)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_status_posts_expiry ON status_posts(status, expires_at)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_status_posts_native ON status_posts(native_message_id)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS status_post_views (
        post_id TEXT NOT NULL,
        viewer_jid TEXT NOT NULL,
        delivered_at INTEGER,
        viewed_at INTEGER,
        PRIMARY KEY (post_id, viewer_jid)
      );
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_status_post_views_post ON status_post_views(post_id)');
  }

  private mapPost(value: unknown): StatusPost {
    const row = readSqliteRow(value);
    const mediaUrl = readNullableSqliteText(row, 'media_url');
    const backgroundColor = readNullableSqliteText(row, 'background_color');
    const font = readNullableSqliteNumber(row, 'font');
    const postedAt = readNullableSqliteNumber(row, 'posted_at');
    const expiresAt = readNullableSqliteNumber(row, 'expires_at');
    const nativeMessageId = readNullableSqliteText(row, 'native_message_id');
    const audienceCount = readNullableSqliteNumber(row, 'audience_count');
    const failureReason = readNullableSqliteText(row, 'failure_reason');
    const claimOwner = readNullableSqliteText(row, 'claim_owner');
    const claimExpiresAt = readNullableSqliteNumber(row, 'claim_expires_at');
    const dispatchStartedAt = readNullableSqliteNumber(row, 'dispatch_started_at');
    const intentId = readNullableSqliteText(row, 'intent_id');
    return {
      id: readSqliteText(row, 'id'),
      kind: readChoice(readSqliteText(row, 'kind'), STATUS_POST_KINDS, 'status post kind'),
      text: readSqliteText(row, 'text'),
      ...(mediaUrl !== null ? { mediaUrl } : {}),
      ...(backgroundColor !== null ? { backgroundColor } : {}),
      ...(font !== null ? { font } : {}),
      audienceFilter: decodeAudienceFilter(readSqliteText(row, 'audience_filter_json')),
      status: readChoice(readSqliteText(row, 'status'), STATUS_POST_STATES, 'status post state'),
      scheduledAt: readSqliteNumber(row, 'scheduled_at'),
      ...(postedAt !== null ? { postedAt } : {}),
      ...(expiresAt !== null ? { expiresAt } : {}),
      ...(nativeMessageId !== null ? { nativeMessageId } : {}),
      ...(audienceCount !== null ? { audienceCount } : {}),
      ...(failureReason !== null ? { failureReason } : {}),
      revision: readSqliteNumber(row, 'revision'),
      ...(claimOwner !== null ? { claimOwner } : {}),
      ...(claimExpiresAt !== null ? { claimExpiresAt } : {}),
      ...(dispatchStartedAt !== null ? { dispatchStartedAt } : {}),
      ...(intentId !== null ? { intentId } : {}),
      createdBy: readChoice(readSqliteText(row, 'created_by'), ['owner', 'agent'], 'status post creator'),
      createdAt: readSqliteNumber(row, 'created_at'),
      updatedAt: readSqliteNumber(row, 'updated_at'),
    };
  }

  create(input: StatusPostInput, now = Date.now()): StatusPost {
    assertValidStatusPostInput(input);
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO status_posts (
        id, kind, text, media_url, background_color, font, audience_filter_json,
        status, scheduled_at, revision, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, 1, ?, ?, ?)
    `).run(
      id, input.kind, input.text, input.mediaUrl ?? null, input.backgroundColor ?? null,
      input.font ?? null, JSON.stringify(input.audienceFilter), input.scheduledAt,
      input.createdBy, now, now,
    );
    const created = this.get(id);
    if (!created) throw new Error(`Failed to load created status post ${id}`);
    return created;
  }

  get(id: string): StatusPost | undefined {
    const row = this.db.prepare('SELECT * FROM status_posts WHERE id = ? LIMIT 1').get(id);
    return row ? this.mapPost(row) : undefined;
  }

  getByNativeMessageId(nativeMessageId: string): StatusPost | undefined {
    const row = this.db.prepare('SELECT * FROM status_posts WHERE native_message_id = ? LIMIT 1').get(nativeMessageId);
    return row ? this.mapPost(row) : undefined;
  }

  list(limit = 50): StatusPost[] {
    const capped = Math.min(Math.max(1, Math.trunc(limit) || 50), 200);
    return this.db.prepare('SELECT * FROM status_posts ORDER BY created_at DESC LIMIT ?')
      .all(capped).map((row) => this.mapPost(row));
  }

  /** Scheduled posts whose time has come, oldest first. */
  due(now = Date.now(), limit = 10): StatusPost[] {
    return this.db.prepare(`
      SELECT * FROM status_posts WHERE status = 'scheduled' AND scheduled_at <= ?
      ORDER BY scheduled_at ASC LIMIT ?
    `).all(now, Math.min(Math.max(1, Math.trunc(limit) || 10), 50)).map((row) => this.mapPost(row));
  }

  /** Posts stuck in `posting`; the service reconciles them against the ledger. */
  posting(): StatusPost[] {
    return this.db.prepare("SELECT * FROM status_posts WHERE status = 'posting' ORDER BY updated_at ASC")
      .all().map((row) => this.mapPost(row));
  }

  /** When the most recent post actually landed; drives the scheduler min-interval. */
  lastPostedAt(): number | undefined {
    const row = this.db.prepare('SELECT MAX(posted_at) AS posted_at FROM status_posts').get();
    if (!row) return undefined;
    return readNullableSqliteNumber(readSqliteRow(row), 'posted_at') ?? undefined;
  }

  /**
   * Claim a due post for dispatch. The lease fences concurrent ticks; the
   * claim alone never proves a network call happened (see
   * markDispatchStarted), which is what makes restart recovery exact.
   */
  claim(id: string, owner: string, now = Date.now(), leaseMs = 120_000): StatusPost | undefined {
    return sqliteTransaction(this.db, 'immediate', () => {
      const changed = this.db.prepare(`
        UPDATE status_posts SET status = 'posting', claim_owner = ?, claim_expires_at = ?, updated_at = ?
        WHERE id = ? AND status = 'scheduled' AND scheduled_at <= ?
      `).run(owner, now + leaseMs, now, id, now);
      return changed.changes === 1 ? this.get(id) : undefined;
    });
  }

  /** Record that the ledger intent exists and dispatch is about to start. */
  markDispatchStarted(id: string, intentId: string, now = Date.now()): StatusPost | undefined {
    const changed = this.db.prepare(`
      UPDATE status_posts SET dispatch_started_at = ?, intent_id = ?, updated_at = ?
      WHERE id = ? AND status = 'posting'
    `).run(now, intentId, now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  markPosted(id: string, nativeMessageId: string, audienceCount: number, postedAt = Date.now()): StatusPost | undefined {
    if (!nativeMessageId.trim()) throw new Error('Native message ID required');
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'posted', native_message_id = ?, audience_count = ?,
        posted_at = ?, expires_at = ?, claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'posting'
    `).run(nativeMessageId, audienceCount, postedAt, postedAt + STATUS_VISIBILITY_MS, postedAt, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  markFailed(id: string, reason: string, now = Date.now()): StatusPost | undefined {
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'failed', failure_reason = ?,
        claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status IN ('scheduled', 'posting')
    `).run(reason, now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  markUncertain(id: string, reason: string, now = Date.now()): StatusPost | undefined {
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'uncertain', failure_reason = ?,
        claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'posting'
    `).run(reason, now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  /** A claimed post that provably never dispatched goes back on the schedule. */
  rescheduleClaimed(id: string, now = Date.now()): StatusPost | undefined {
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'scheduled', claim_owner = NULL, claim_expires_at = NULL,
        dispatch_started_at = NULL, intent_id = NULL, updated_at = ?
      WHERE id = ? AND status = 'posting' AND dispatch_started_at IS NULL
    `).run(now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  cancel(id: string, now = Date.now()): StatusPost | undefined {
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'cancelled', claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'scheduled'
    `).run(now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  /** Move a scheduled post; the revision bump keys a fresh ledger intent. */
  reschedule(id: string, scheduledAt: number, now = Date.now()): StatusPost | undefined {
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt < 1) {
      throw new Error('Invalid status post: scheduledAt must be a positive timestamp');
    }
    const changed = this.db.prepare(`
      UPDATE status_posts SET scheduled_at = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND status = 'scheduled'
    `).run(scheduledAt, now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  /**
   * Operator repost of an uncertain post: a fresh revision on the schedule.
   * The old attempt's outcome stays recorded in the ledger; the new
   * revision can never collide with its intent.
   */
  repostUncertain(id: string, scheduledAt: number, now = Date.now()): StatusPost | undefined {
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt < 1) {
      throw new Error('Invalid status post: scheduledAt must be a positive timestamp');
    }
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'scheduled', scheduled_at = ?, revision = revision + 1,
        failure_reason = NULL, dispatch_started_at = NULL, intent_id = NULL,
        claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'uncertain'
    `).run(scheduledAt, now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  markDeleted(id: string, now = Date.now()): StatusPost | undefined {
    const changed = this.db.prepare(`
      UPDATE status_posts SET status = 'deleted', updated_at = ?
      WHERE id = ? AND status IN ('posted', 'expired')
    `).run(now, id);
    return changed.changes === 1 ? this.get(id) : undefined;
  }

  /** Flip posted posts past their 24h visibility window; returns the flipped posts. */
  expirePosted(now = Date.now()): StatusPost[] {
    return sqliteTransaction(this.db, 'immediate', () => {
      const rows = this.db.prepare(`
        SELECT * FROM status_posts WHERE status = 'posted' AND expires_at IS NOT NULL AND expires_at <= ?
        ORDER BY expires_at ASC
      `).all(now).map((row) => this.mapPost(row));
      for (const post of rows) {
        this.db.prepare("UPDATE status_posts SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'posted'")
          .run(now, post.id);
      }
      const expired: StatusPost[] = [];
      for (const post of rows) {
        const fresh = this.get(post.id);
        if (fresh) expired.push(fresh);
      }
      return expired;
    });
  }

  /**
   * Restart recovery for expired dispatch claims. A claim that never
   * started dispatch reschedules (provably nothing was sent); a claim that
   * started without a native message id holds as uncertain for the
   * operator — the ledger reconciliation may still resolve it first.
   */
  recoverInterrupted(now = Date.now()): { rescheduled: StatusPost[]; uncertain: StatusPost[] } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const stale = this.db.prepare(`
        SELECT * FROM status_posts WHERE status = 'posting'
          AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?
      `).all(now).map((row) => this.mapPost(row));
      const rescheduled: StatusPost[] = [];
      const uncertain: StatusPost[] = [];
      for (const post of stale) {
        if (post.dispatchStartedAt === undefined && post.nativeMessageId === undefined) {
          const back = this.rescheduleClaimed(post.id, now);
          if (back) rescheduled.push(back);
        } else if (post.nativeMessageId === undefined) {
          const held = this.markUncertain(post.id, 'dispatch_interrupted', now);
          if (held) uncertain.push(held);
        }
      }
      return { rescheduled, uncertain };
    });
  }

  /**
   * Fold one transport receipt into the per-viewer stats. Receipts for an
   * unknown message id (another device's status, a pre-restart post whose
   * row is gone) are ignored, never invented into a post.
   */
  recordReceipt(
    nativeMessageId: string,
    viewerJid: string,
    kind: 'delivered' | 'viewed',
    at: number,
  ): StatusPost | undefined {
    const post = this.getByNativeMessageId(nativeMessageId);
    if (!post || !viewerJid.trim()) return undefined;
    const viewer = viewerJid.trim();
    if (kind === 'viewed') {
      this.db.prepare(`
        INSERT INTO status_post_views (post_id, viewer_jid, delivered_at, viewed_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(post_id, viewer_jid) DO UPDATE SET
          viewed_at = COALESCE(status_post_views.viewed_at, excluded.viewed_at),
          delivered_at = COALESCE(status_post_views.delivered_at, excluded.delivered_at)
      `).run(post.id, viewer, at, at);
    } else {
      this.db.prepare(`
        INSERT INTO status_post_views (post_id, viewer_jid, delivered_at) VALUES (?, ?, ?)
        ON CONFLICT(post_id, viewer_jid) DO UPDATE SET
          delivered_at = COALESCE(status_post_views.delivered_at, excluded.delivered_at)
      `).run(post.id, viewer, at);
    }
    return post;
  }

  listViews(postId: string, limit = 200): StatusPostView[] {
    const capped = Math.min(Math.max(1, Math.trunc(limit) || 200), 500);
    const views: StatusPostView[] = [];
    for (const value of this.db.prepare(`
      SELECT post_id, viewer_jid, delivered_at, viewed_at FROM status_post_views
      WHERE post_id = ? ORDER BY COALESCE(viewed_at, delivered_at) DESC LIMIT ?
    `).all(postId, capped)) {
      const row = readSqliteRow(value);
      const deliveredAt = readNullableSqliteNumber(row, 'delivered_at');
      const viewedAt = readNullableSqliteNumber(row, 'viewed_at');
      const view: StatusPostView = {
        postId: readSqliteText(row, 'post_id'),
        viewerJid: readSqliteText(row, 'viewer_jid'),
      };
      if (deliveredAt !== null) view.deliveredAt = deliveredAt;
      if (viewedAt !== null) view.viewedAt = viewedAt;
      views.push(view);
    }
    return views;
  }

  stats(postId: string): StatusPostStats {
    const post = this.get(postId);
    const row = this.db.prepare(`
      SELECT COUNT(*) AS viewers,
        SUM(CASE WHEN delivered_at IS NOT NULL THEN 1 ELSE 0 END) AS delivered,
        SUM(CASE WHEN viewed_at IS NOT NULL THEN 1 ELSE 0 END) AS viewed
      FROM status_post_views WHERE post_id = ?
    `).get(postId);
    const counts = row ? readSqliteRow(row) : {};
    const delivered = typeof counts.delivered === 'number' ? counts.delivered : 0;
    const viewed = typeof counts.viewed === 'number' ? counts.viewed : 0;
    const audienceCount = post?.audienceCount ?? 0;
    return {
      postId,
      audienceCount,
      delivered,
      viewed,
      viewRate: audienceCount > 0 ? viewed / audienceCount : 0,
    };
  }
}
